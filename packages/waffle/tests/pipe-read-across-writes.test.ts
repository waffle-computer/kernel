import { afterEach, describe, expect, test } from "bun:test"
import { PipeDirection } from "../core/slot-kind.js"
import { PollEvent } from "../core/wasi/poll-event.js"
import { PipeController, PipeErrno, type PipeEndpoint } from "../proc/pipes.js"
import { PipeRealm, auditPipePages, eachStep } from "./fixtures/pipe-interleave.ts"
import { watchPipeEdges } from "./fixtures/pipe-epoll.ts"

// A read goes on across writes until its buffer is full or the pipe is empty, as Linux's
// pipe_read does, including after another process held the read end.
const SELECTION_AT = 32
/** The records on one page. The last reader of a page frees it. */
const RECORD_PAGE = 64
const AGAIN = -PipeErrno.AGAIN
const { READ, WRITE } = PipeDirection

const open: PipeController[] = []
afterEach(() => {
  for (const pipe of open.splice(0)) pipe.dispose()
})
function controller(options: ConstructorParameters<typeof PipeController>[0] = {}) {
  const pipe = new PipeController(options)
  open.push(pipe)
  return pipe
}
/** Bytes `from`, `from + 1`, ... so a hole, a repeat or a swap shows. */
function bytes(from: number, count: number): Uint8Array {
  return Uint8Array.from({ length: count }, (_, index) => from + index)
}
/** One nonblocking read: its bytes, or its negative errno. */
function read(end: PipeEndpoint, size: number): number[] | number {
  const buffer = new Uint8Array(size)
  const count = end.tryRead([buffer])
  return count < 0 ? count : Array.from(buffer.subarray(0, count))
}
function numbers(from: number, count: number): number[] {
  return Array.from(bytes(from, count))
}

const realms = { first: new PipeRealm(), second: new PipeRealm(), stale: new PipeRealm() }

for (const mode of ["direct", "shared"] as const) {
  describe(`${mode} pipe`, () => {
    function pair(options?: ConstructorParameters<typeof PipeController>[0]) {
      const pipe = controller(options)
      const reader = pipe.retain(1, READ)
      const writer = pipe.retain(2, WRITE)
      if (mode === "shared") pipe.retain(3, READ).close()
      const take = (size: number) => read(reader, size)
      return { pipe, reader, writer, take }
    }

    test("a read returns the bytes of several writes", () => {
      const { writer, take } = pair()
      writer.tryWrite([bytes(0, 10)])
      writer.tryWrite([bytes(10, 20)])
      expect(take(64)).toEqual(numbers(0, 30))
      expect(take(64)).toBe(AGAIN)
      writer.close()
      expect(take(64)).toEqual([])
    })

    test("a read that fills its buffer leaves the rest of a write for the next one", () => {
      const { writer, take } = pair()
      for (const from of [0, 10, 20]) writer.tryWrite([bytes(from, 10)])
      expect(take(15)).toEqual(numbers(0, 15))
      expect(take(15)).toEqual(numbers(15, 15))
    })

    test("a read crosses writers in the order they wrote", () => {
      const { pipe, writer, take } = pair()
      const other = pipe.retain(4, WRITE)
      writer.tryWrite([bytes(0, 3)])
      other.tryWrite([bytes(3, 4)])
      writer.tryWrite([bytes(7, 2)])
      other.tryWrite([bytes(9, 1)])
      expect(take(64)).toEqual(numbers(0, 10))
    })

    // A writer's ticket comes before its record is published, so a record can appear behind one
    // with a newer ticket. After both writers closed, one read still returns all that is left.
    test("a write published after a newer one is read before the end", () => {
      const { pipe, writer: newer, take } = pair()
      const late = pipe.retain(4, WRITE)
      realms.first.pause("write.copied", () => {
        expect(newer.tryWrite([bytes(1, 2)])).toBe(2)
        expect(take(1)).toEqual([1])
      })
      expect(realms.first.adopt(late).tryWrite([bytes(3, 2)])).toBe(2)
      expect(realms.first.settled).toBe(true)
      late.close()
      newer.close()
      expect(take(64)).toEqual([2, 3, 4])
      expect(take(64)).toEqual([])
    })

    test("a vectored read fills every buffer in turn", () => {
      const { reader, writer } = pair()
      for (const from of [0, 4, 8]) writer.tryWrite([bytes(from, 4)])
      const buffers = [3, 0, 6, 10].map((size) => new Uint8Array(size))
      expect(reader.tryRead(buffers)).toBe(12)
      expect(buffers.flatMap((buffer) => Array.from(buffer))).toEqual(
        numbers(0, 12).concat(Array.from({ length: 7 }, () => 0)),
      )
    })

    test("many one-byte writes come back in one read", () => {
      const { writer, take } = pair()
      for (let at = 0; at < 256; at++) writer.tryWrite([bytes(at, 1)])
      expect(take(4096)).toEqual(numbers(0, 256))
    })
  })
}

// Another thread of the process reads the same end. Linux's pipe mutex keeps the bytes of one
// read consecutive; here a read stops early instead of skipping what the other one took.
describe("two threads read one end", () => {
  class Stopped extends Error {}
  /** Four records over two writers: 0-3, 4-9, 10-11 and 12-19. */
  function filled() {
    const pipe = controller()
    const reader = pipe.retain(1, READ)
    const writers = [pipe.retain(2, WRITE), pipe.retain(3, WRITE)]
    let from = 0
    for (const [index, size] of [4, 6, 2, 8].entries()) {
      writers[index % 2]!.tryWrite([bytes(from, size)])
      from += size
    }
    return { pipe, reader, total: from }
  }
  /** Every read is consecutive, and together they hold each byte once. */
  function expectWhole(reads: readonly (number[] | number)[], total: number): void {
    const taken = reads.filter((one) => typeof one !== "number")
    for (const one of taken) expect(one).toEqual(numbers(one[0] ?? 0, one.length))
    expect(taken.flat().toSorted((left, right) => left - right)).toEqual(numbers(0, total))
  }
  function drain(end: PipeEndpoint, size: number): (number[] | number)[] {
    const reads: (number[] | number)[] = []
    for (let next = read(end, size); typeof next !== "number"; next = read(end, size))
      reads.push(next)
    return reads
  }

  for (const [size, other] of [
    [64, 1],
    [64, 5],
    [64, 64],
    [7, 3],
    [7, 64],
  ] as const) {
    test(`${size} bytes, with ${other} read by the other at every step`, () => {
      let shortened = 0
      for (let step = 1, reached = true; reached; step++) {
        reached = false
        const { reader, total } = filled()
        const first = realms.first.adopt(reader)
        const second = realms.second.adopt(reader)
        const reads: (number[] | number)[] = []
        const act = (n: number) => {
          if (n !== step) return
          reached = true
          reads.push(read(second, other))
        }
        const own = eachStep(realms.first, act, () => read(first, size))
        if (typeof own !== "number" && own.length < Math.min(size, total)) shortened++
        expectWhole(reads.concat([own], drain(reader, 64)), total)
      }
      expect(shortened).toBeGreaterThan(0)
    })
  }

  // EAGAIN means the pipe was empty. An edge-triggered watch reports these bytes only once, so a
  // read that lost a claim to the other thread has to try again while there are bytes left.
  for (const sharedReader of [false, true]) {
    for (const sizes of [[4], [1, 3], [1, 1, 2]]) {
      const name = `${sharedReader ? "shared" : "direct"} writes of ${sizes.join(", ")}`
      test(`${name}: losing a byte to the other is no EAGAIN`, () => {
        for (let step = 1, reached = true; reached; step++) {
          reached = false
          const pipe = controller()
          const reader = pipe.retain(1, READ)
          const writers = [pipe.retain(2, WRITE), pipe.retain(3, WRITE)]
          if (sharedReader) pipe.retain(4, READ).close()
          let from = 0
          for (const [index, size] of sizes.entries()) {
            writers[index % 2]!.tryWrite([bytes(from, size)])
            from += size
          }
          const first = realms.first.adopt(reader)
          const second = realms.second.adopt(reader)
          const reads: (number[] | number)[] = []
          const act = (n: number) => {
            if (n !== step) return
            reached = true
            reads.push(read(second, 1))
          }
          const own = eachStep(realms.first, act, () => read(first, 3))
          expect(own).not.toBe(AGAIN)
          expectWhole(reads.concat([own], drain(reader, 64)), 4)
        }
      })
    }
  }

  // The first record is pinned and half read. When the other reader takes its last bytes, the
  // same ring's next record is the pipe's oldest, not the other ring's. The record is the last on
  // its page, so a look at it can find the page gone.
  test("a record finished meanwhile never makes a read skip to a later write", () => {
    for (let step = 1, reached = true; reached; step++) {
      reached = false
      const pipe = controller({ capacity: 4 * RECORD_PAGE })
      const reader = pipe.retain(1, READ)
      const [one, two] = [pipe.retain(2, WRITE), pipe.retain(3, WRITE)]
      for (let n = 1; n < RECORD_PAGE; n++) one.tryWrite([bytes(0, 1)])
      drain(reader, RECORD_PAGE)
      one.tryWrite([bytes(0, 2)])
      one.tryWrite([bytes(2, 1)])
      two.tryWrite([bytes(3, 1)])
      expect(read(reader, 1)).toEqual([0])
      const first = realms.first.adopt(reader)
      const second = realms.second.adopt(reader)
      const reads: (number[] | number)[] = []
      const act = (n: number) => {
        if (n !== step) return
        reached = true
        reads.push(read(second, 1))
      }
      const own = eachStep(realms.first, act, () => read(first, 1))
      // Whichever came first took byte 1; the other one must not see byte 3 before byte 2.
      const taken = reads.concat([own]).filter((one) => typeof one !== "number")
      expect(taken.flat().toSorted((left, right) => left - right)).toEqual(numbers(1, taken.length))
      expectWhole([[0]].concat(taken, drain(reader, 4) as number[][]), 4)
    }
  })

  // The third reader chose the first record, then stopped before pinning it. Were the selection
  // word ever to return to an earlier value, it could pin that record again once it is consumed,
  // and the first reader would take its own pin for untouched and skip the second one's bytes.
  test("a third reader that resumes a stale choice cannot hide what the second took", () => {
    let resumed = 0
    for (let step = 1, reached = true; reached; step++) {
      reached = false
      const { reader, total } = filled()
      const first = realms.first.adopt(reader)
      const second = realms.second.adopt(reader)
      const stale = realms.stale.adopt(reader)
      let resume: (() => void) | undefined
      const cas = realms.stale.atomics.compareExchange
      realms.stale.atomics.compareExchange = ((
        word: BigInt64Array,
        at: number,
        old: bigint,
        next: bigint,
      ) => {
        if (word.byteOffset !== SELECTION_AT) return cas(word, at, old, next)
        resume = () => void Atomics.compareExchange(word, at, old, next)
        throw new Stopped()
      }) as typeof cas
      expect(() => read(stale, 64)).toThrow(Stopped)
      realms.stale.atomics.compareExchange = cas
      const reads: (number[] | number)[] = []
      const act = (n: number) => {
        if (n !== step) return
        reached = true
        reads.push(read(second, 6))
        resume?.()
        resumed++
      }
      const own = eachStep(realms.first, act, () => read(first, 64))
      expectWhole(reads.concat([own], drain(reader, 64)), total)
    }
    expect(resumed).toBeGreaterThan(20)
  })
})

test("random readers, writers and sizes never see a short read at the end", () => {
  let seed = 7
  const random = (below: number) => {
    seed = (Math.imul(seed, 1_103_515_245) + 12_345) >>> 0
    return (seed >>> 16) % below
  }
  for (let round = 0; round < 400; round++) {
    const pipe = controller({ capacity: 64 << random(3), maxWriters: 3 })
    const readers = [pipe.retain(1, READ), pipe.retain(2, READ)] as const
    const writers = [3, 4, 5].map((pid) => pipe.retain(pid, WRITE))
    const capacity = readers[0].handle().capacity
    let written = 0
    const seen: number[] = []
    const step = (ended: boolean) => {
      const size = 1 + random(capacity * 2)
      const got = read(readers[random(2)]!, size)
      if (typeof got === "number") return
      const most = Math.min(size, written - seen.length)
      if (ended) expect(got.length).toBe(most)
      seen.push(...got)
    }
    for (let turn = 0; turn < 30; turn++) {
      const moved = writers[random(3)]!.tryWrite([bytes(written, 1 + random(20))])
      written += Math.max(0, moved)
      step(false)
    }
    for (const writer of writers) writer.close()
    for (let turn = 0; turn < 4000 && seen.length < written; turn++) {
      step(true)
    }
    expect(seen).toEqual(numbers(0, written))
    expect(auditPipePages(readers[0].handle())).toEqual([])
    pipe.dispose()
  }
})
// Both threads were told once. The first one's EAGAIN would let it wait for an event that never
// comes, with three bytes in the pipe.
test("an edge-triggered watch on a direct pipe is not left with bytes after EAGAIN", async () => {
  const pipe = controller()
  const reader = pipe.retain(10, READ)
  const writer = pipe.retain(12, WRITE)
  const watch = await watchPipeEdges(pipe, reader)
  writer.tryWrite([bytes(0, 4)])
  expect(watch.wait() & PollEvent.POLLIN).not.toBe(0)
  const first = realms.first.adopt(reader)
  const second = realms.second.adopt(reader)
  realms.first.pause("read.copied", () => expect(read(second, 1)).toEqual([0]))
  expect(read(first, 3)).toEqual([1, 2, 3])
  expect(realms.first.settled).toBe(true)
  expect(read(first, 3)).toBe(AGAIN)
  expect(watch.wait()).toBe(0)
  watch.close()
})
