import { afterEach, describe, expect, test } from "bun:test"
import { PipeDirection } from "../core/slot-kind.js"
import { PollEvent } from "../core/wasi/poll-event.js"
import { PipeController, PipeErrno, PipeState, type PipeEndpoint } from "../proc/pipes.js"
import { PipeRealm, auditPipePages, eachStep } from "./fixtures/pipe-interleave.ts"
import { watchPipeEdges } from "./fixtures/pipe-epoll.ts"

// A read goes on across writes until its buffer is full or the pipe is empty, as Linux's
// pipe_read does, whether the reader takes the bytes itself or a relay delivers them.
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
  const pipe = new PipeController({ relay: "manual", ...options })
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

for (const mode of ["direct", "relay"] as const) {
  describe(`${mode} pipe`, () => {
    function pair(options?: ConstructorParameters<typeof PipeController>[0]) {
      const pipe = controller(options)
      const reader = pipe.retain(1, READ)
      const writer = pipe.retain(2, WRITE)
      if (mode === "relay") pipe.retain(3, READ).close()
      /** Read as a program that retries at EAGAIN, giving the relay one turn. */
      const take = (size: number) => {
        const first = read(reader, size)
        if (mode === "direct" || first !== AGAIN) return first
        pipe.pumpRelay()
        return read(reader, size)
      }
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
      const { pipe, reader, writer } = pair()
      for (const from of [0, 4, 8]) writer.tryWrite([bytes(from, 4)])
      const buffers = [3, 0, 6, 10].map((size) => new Uint8Array(size))
      if (mode === "relay") {
        expect(reader.tryRead(buffers)).toBe(AGAIN)
        pipe.pumpRelay()
      }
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
  for (const relay of [false, true]) {
    for (const sizes of [[4], [1, 3], [1, 1, 2]]) {
      const name = `${relay ? "relay" : "direct"} writes of ${sizes.join(", ")}`
      test(`${name}: losing a byte to the other is no EAGAIN`, () => {
        for (let step = 1, reached = true; reached; step++) {
          reached = false
          const pipe = controller()
          const reader = pipe.retain(1, READ)
          const writers = [pipe.retain(2, WRITE), pipe.retain(3, WRITE)]
          if (relay) pipe.retain(4, READ).close()
          let from = 0
          for (const [index, size] of sizes.entries()) {
            writers[index % 2]!.tryWrite([bytes(from, size)])
            from += size
          }
          if (relay) {
            expect(read(reader, 64)).toBe(AGAIN)
            pipe.pumpRelay()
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

function relayed(options?: ConstructorParameters<typeof PipeController>[0]) {
  const pipe = controller(options)
  const readers = [pipe.retain(1, READ), pipe.retain(2, READ)] as const
  return { pipe, readers, writer: pipe.retain(3, WRITE) }
}

// The read found the pipe empty. Then the last writer writes and closes, and a second process
// reads too, so the relay takes those bytes from the writers.
test("a read is no end of file while a relay that just started holds the last bytes", () => {
  for (let step = 1, reached = true; reached; step++) {
    reached = false
    const pipe = controller()
    const reader = pipe.retain(1, READ)
    const writer = pipe.retain(2, WRITE)
    const first = realms.first.adopt(reader)
    const act = (n: number) => {
      if (n !== step) return
      reached = true
      writer.tryWrite([bytes(0, 10)])
      writer.close()
      const other = pipe.retain(3, READ)
      read(other, 64)
      pipe.pumpRelay()
      other.close()
    }
    const own = eachStep(realms.first, act, () => read(first, 64))
    if (typeof own === "number") expect(own).toBe(AGAIN)
    else expect(own).toEqual(numbers(0, 10))
  }
})

test("a larger read raises an ask the relay has not answered", () => {
  const { pipe, readers, writer } = relayed()
  const [reader] = readers
  expect(read(reader, 1)).toBe(AGAIN)
  expect(read(reader, 64)).toBe(AGAIN)
  writer.tryWrite([bytes(0, 10)])
  writer.tryWrite([bytes(10, 20)])
  pipe.pumpRelay()
  expect(read(reader, 64)).toEqual(numbers(0, 30))
})

// A read asks the relay for bytes only after it found its delivery empty. The relay can deliver in
// between. An ask made after that belongs to no waiting read: left behind, it would take the start of
// the next writes into a delivery of its own size, and a later, larger read would return only that.
describe("a delivery that arrives while its read gives up", () => {
  /** A blocked read that asked once meets the relay's turn at `step`, then takes the delivery. */
  function readAgainst(step: number) {
    const { pipe, readers, writer } = relayed()
    const reader = realms.first.adopt(readers[0])
    expect(read(reader, 64)).toBe(AGAIN)
    writer.tryWrite([bytes(0, 10)])
    writer.tryWrite([bytes(10, 20)])
    let reached = false
    const act = (n: number) => {
      if (n !== step) return
      reached = true
      pipe.pumpRelay()
    }
    let got = eachStep(realms.first, act, () => read(reader, 64))
    // The relay's own wake lets the read go on before the relay looks again.
    if (got === AGAIN && reached) got = read(reader, 64)
    if (!reached) pipe.pumpRelay()
    expect(reached ? got : read(reader, 64)).toEqual(numbers(0, 30))
    return { pipe, reader, writer, reached }
  }
  function writeOnes(writer: PipeEndpoint, count: number): void {
    for (let at = 0; at < count; at++) expect(writer.tryWrite([bytes(at, 1)])).toBe(1)
  }

  for (const ended of [false, true])
    test(`it leaves no ask behind, with the writer ${ended ? "closed" : "open"}`, () => {
      for (let step = 1, reached = true; reached; step++) {
        const after = readAgainst(step)
        reached = after.reached
        const { pipe, reader, writer } = after
        pipe.pumpRelay()
        writeOnes(writer, 300)
        if (ended) writer.close()
        pipe.pumpRelay()
        expect(read(reader, 512)).toBe(AGAIN)
        pipe.pumpRelay()
        expect(read(reader, 512)).toEqual(numbers(0, 300))
      }
    })
})

describe("a relay pipe after its last writer closed", () => {
  test("a delivery made for a smaller read is swapped for a full one", () => {
    const { pipe, readers, writer } = relayed()
    const [reader] = readers
    expect(read(reader, 10)).toBe(AGAIN)
    for (const from of [0, 30, 60]) writer.tryWrite([bytes(from, 30)])
    writer.close()
    pipe.pumpRelay()
    // The relay delivered ten bytes; the read asks for the rest rather than return only those.
    expect(read(reader, 64)).toBe(AGAIN)
    pipe.pumpRelay()
    expect(read(reader, 64)).toEqual(numbers(0, 64))
    expect(read(reader, 64)).toBe(AGAIN)
    pipe.pumpRelay()
    expect(read(reader, 64)).toEqual(numbers(64, 26))
    expect(read(reader, 64)).toEqual([])
  })

  test("a delivery made before the last write is swapped for a full one", () => {
    const { pipe, readers, writer } = relayed()
    const [reader] = readers
    writer.tryWrite([bytes(0, 10)])
    expect(read(reader, 64)).toBe(AGAIN)
    pipe.pumpRelay()
    writer.tryWrite([bytes(10, 20)])
    writer.close()
    expect(read(reader, 64)).toBe(AGAIN)
    pipe.pumpRelay()
    expect(read(reader, 64)).toEqual(numbers(0, 30))
  })

  test("with a writer still open, a delivery that is already there is returned as it is", () => {
    const { pipe, readers, writer } = relayed()
    const [reader] = readers
    writer.tryWrite([bytes(0, 10)])
    expect(read(reader, 64)).toBe(AGAIN)
    pipe.pumpRelay()
    writer.tryWrite([bytes(10, 20)])
    expect(read(reader, 64)).toEqual(numbers(0, 10))
  })

  test("a read for more than the pipe can deliver at once takes the largest delivery", () => {
    const capacity = 64
    const { pipe, readers, writer } = relayed({ capacity })
    const [reader] = readers
    const other = pipe.retain(4, WRITE)
    let total = 0
    // Unread bytes beyond one capacity: what the relay staged, and the rings it emptied, refilled.
    expect(read(reader, capacity)).toBe(AGAIN)
    for (let round = 0; round < 4; round++) {
      for (const end of [writer, other])
        for (let moved = end.tryWrite([bytes(total, 8)]); moved > 0;) {
          total += moved
          moved = end.tryWrite([bytes(total, 8)])
        }
      pipe.pumpRelay()
    }
    expect(total).toBeGreaterThan(capacity)
    writer.close()
    other.close()
    const sizes: number[] = []
    for (let turn = 0; turn < 20 && sizes.at(-1) !== 0; turn++) {
      const got = read(reader, 1000)
      if (typeof got !== "number") sizes.push(got.length)
      else pipe.pumpRelay()
    }
    const full = Math.floor(total / capacity)
    expect(sizes).toEqual(
      Array.from({ length: full }, () => capacity).concat(total % capacity || [], 0),
    )
  })

  /** Four writers fill the pipe with 3001-byte writes until none can write more. */
  function fillFromWriters(pipe: PipeController, first: PipeEndpoint) {
    const writers = [first].concat([4, 5, 6].map((pid) => pipe.retain(pid, WRITE)))
    let total = 0
    for (let blocked = 0; blocked < writers.length;)
      for (const writer of writers) {
        const moved = writer.tryWrite([new Uint8Array(3001)])
        blocked = moved > 0 ? 0 : blocked + 1
        total += Math.max(0, moved)
      }
    return { writers, total }
  }

  // Several writers' unread pages fill the pool, so a full delivery needs all of them back.
  test("a full delivery has its pages though several writers filled the pipe", () => {
    const { pipe, readers, writer: first } = relayed({ maxWriters: 4 })
    const [reader] = readers
    const { writers, total } = fillFromWriters(pipe, first)
    for (const writer of writers) writer.close()
    let left = total
    for (let turn = 0; turn < 20 && left > 0; turn++) {
      const got = read(reader, 65_536)
      if (typeof got === "number") pipe.pumpRelay()
      else {
        expect(got.length).toBe(Math.min(65_536, left))
        left -= got.length
      }
    }
    expect(left).toBe(0)
    pipe.pumpRelay()
    expect(auditPipePages(reader.handle())).toEqual([])
  })

  // A writer stopped for good inside a write keeps its ring's pages, so the relay cannot always
  // make a full delivery. The read then takes what there is instead of asking for ever.
  test("pages that never come back shorten a read but do not stop it", () => {
    const { pipe, readers, writer: first } = relayed({ maxWriters: 4 })
    const [reader] = readers
    const { writers, total } = fillFromWriters(pipe, first)
    const state = new PipeState(first.handle())
    for (const [slot, ring] of state.writers.entries())
      ring.enterWrite(writers.find((writer) => writer.handle().slot === slot)!.incarnation)
    for (const writer of writers) writer.close()
    const sizes: number[] = []
    for (let turn = 0; turn < 20 && sizes.at(-1) !== 0; turn++) {
      const got = read(reader, 65_536)
      if (typeof got === "number") pipe.pumpRelay()
      else sizes.push(got.length)
    }
    expect(sizes[0]).toBeLessThan(65_536)
    expect(sizes.reduce((sum, size) => sum + size, 0)).toBe(total)
    expect(sizes.at(-1)).toBe(0)
  })

  // Each reader asks again and again before the other got to read: the worst order.
  for (const [large, small] of [
    [64, 10],
    [100, 7],
    [64, 64],
  ] as const) {
    for (const ended of [true, false]) {
      test(`readers of ${large} and ${small} bytes taking turns both get on, ${ended ? "ended" : "open"}`, () => {
        const { pipe, readers, writer } = relayed()
        writer.tryWrite([bytes(0, 200)])
        if (ended) writer.close()
        const seen: number[] = []
        let turns = 0
        while (seen.length < 200 && turns < 200) {
          const size = turns % 2 ? small : large
          const got = read(readers[turns % 2]!, size)
          if (typeof got !== "number") {
            if (ended) expect(got.length).toBe(Math.min(size, 200 - seen.length))
            seen.push(...got)
          }
          pipe.pumpRelay()
          turns++
        }
        expect(seen).toEqual(numbers(0, 200))
      })
    }
  }

  test("a reader that stopped reading gives its delivery to the one that asks", () => {
    const { pipe, readers, writer } = relayed()
    const [silent, asking] = readers
    writer.tryWrite([bytes(0, 20)])
    expect(read(silent, 64)).toBe(AGAIN)
    pipe.pumpRelay()
    expect(read(asking, 64)).toBe(AGAIN)
    pipe.pumpRelay()
    expect(read(asking, 64)).toEqual(numbers(0, 20))
  })

  // A delivery that stays with its reader for a turn leaves the other one waiting. Nothing else
  // moves then, so the relay itself must wake the pipe again, or that reader waits for ever.
  test("a delivery that waits a turn for its reader wakes the pipe", () => {
    const { pipe, readers, writer } = relayed()
    const [first, second] = readers
    writer.tryWrite([bytes(0, 20)])
    expect(read(first, 64)).toBe(AGAIN)
    pipe.pumpRelay()
    // The second reader takes the delivery back once, so the next one waits a turn.
    expect(read(second, 64)).toBe(AGAIN)
    pipe.pumpRelay()
    expect(read(first, 64)).toBe(AGAIN)
    const before = Atomics.load(pipe.notification, 0)
    pipe.pumpRelay()
    expect(Atomics.load(pipe.notification, 0)).not.toBe(before)
    expect(read(second, 64)).toEqual(numbers(0, 20))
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
        const most = Math.min(size, capacity, written - seen.length)
        if (ended) expect(got.length).toBe(most)
        seen.push(...got)
      }
      for (let turn = 0; turn < 30; turn++) {
        const moved = writers[random(3)]!.tryWrite([bytes(written, 1 + random(20))])
        written += Math.max(0, moved)
        step(false)
        if (random(2)) pipe.pumpRelay()
      }
      for (const writer of writers) writer.close()
      for (let turn = 0; turn < 4000 && seen.length < written; turn++) {
        step(true)
        if (random(2)) pipe.pumpRelay()
      }
      expect(seen).toEqual(numbers(0, written))
      pipe.pumpRelay()
      expect(auditPipePages(readers[0].handle())).toEqual([])
      pipe.dispose()
    }
  })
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

describe("an edge-triggered epoll watch on a relay pipe", () => {
  async function watched() {
    const pipe = controller()
    const reader = pipe.retain(10, READ)
    const other = pipe.retain(11, READ)
    const writer = pipe.retain(12, WRITE)
    return { pipe, reader, other, writer, watch: await watchPipeEdges(pipe, reader) }
  }

  test("reports the delivery after a read that returned EAGAIN", async () => {
    const { pipe, reader, writer, watch } = await watched()
    writer.tryWrite([bytes(0, 10)])
    expect(watch.wait() & PollEvent.POLLIN).not.toBe(0)
    expect(read(reader, 64)).toBe(AGAIN)
    expect(watch.wait()).toBe(0)
    pipe.pumpRelay()
    expect(watch.wait() & PollEvent.POLLIN).not.toBe(0)
    expect(read(reader, 64)).toEqual(numbers(0, 10))
    watch.close()
  })

  test("reports the full delivery that a read after the last close waited for", async () => {
    const { pipe, reader, writer, watch } = await watched()
    expect(read(reader, 64)).toBe(AGAIN)
    writer.tryWrite([bytes(0, 10)])
    pipe.pumpRelay()
    writer.tryWrite([bytes(10, 20)])
    writer.close()
    expect(watch.wait() & PollEvent.POLLIN).not.toBe(0)
    expect(read(reader, 64)).toBe(AGAIN)
    expect(watch.wait()).toBe(0)
    pipe.pumpRelay()
    expect(watch.wait() & PollEvent.POLLIN).not.toBe(0)
    expect(read(reader, 64)).toEqual(numbers(0, 30))
    watch.close()
  })
})
