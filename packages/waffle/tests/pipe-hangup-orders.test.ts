import { describe, expect, test } from "bun:test"
import { PipeDirection } from "../core/slot-kind.js"
import { PipeController, PipeErrno, type PipeEndpoint } from "../proc/pipes.js"
import { PipeRealm, eachStep, type PipePausePoint } from "./fixtures/pipe-interleave.ts"

// Writers that stop, close, open or change slots at every step, and a reader that sees the hangup.
// A read beside it returns all that is left, every write stays whole, and then comes the end.
const { READ, WRITE } = PipeDirection
const AGAIN = -PipeErrno.AGAIN
const ID_SHIFT = 4
const READER = 100
const OTHER_READER = 101

const writing = new PipeRealm()
const reading = new PipeRealm()

/** A pipe whose bytes name their write (high four bits) and their place in it (low four). */
class Writes {
  readonly sizes = new Map<number, number>()
  readonly stream: number[] = []
  readonly pipe: PipeController
  readonly reader: PipeEndpoint
  private next = 0
  constructor(
    private readonly relay: boolean,
    maxWriters: number,
  ) {
    this.pipe = new PipeController({ relay: "manual", maxWriters })
    this.reader = this.pipe.retain(READER, READ)
  }
  /** Give the read end a second process for a moment, which turns the relay on. */
  start(): void {
    if (this.relay) this.pipe.retain(OTHER_READER, READ).close()
  }
  put(end: PipeEndpoint, size: number): void {
    const id = this.next++
    const data = Uint8Array.from({ length: size }, (_, at) => (id << ID_SHIFT) | at)
    const count = end.tryWrite([data])
    if (count <= 0) return
    expect(count).toBe(size)
    this.sizes.set(id, size)
  }
  get left(): number {
    let total = 0
    for (const size of this.sizes.values()) total += size
    return total - this.stream.length
  }
  /** One read; with a relay it may need turns. Returns how many bytes it got. */
  take(size: number, end = this.reader): number {
    const buffer = new Uint8Array(size)
    let count = end.tryRead([buffer])
    for (let turn = 0; this.relay && count === AGAIN && turn < 4; turn++) {
      this.pipe.pumpRelay()
      count = end.tryRead([buffer])
    }
    for (const byte of buffer.subarray(0, Math.max(0, count))) this.stream.push(byte)
    return count
  }
  /** Every writer has closed: one read takes the rest, the next one is the end. */
  expectEnd(): void {
    const { left } = this
    if (left) expect(this.take(64)).toBe(left)
    expect(this.take(64)).toBe(0)
    for (let at = 0; at < this.stream.length;) {
      const id = this.stream[at]! >> ID_SHIFT
      const size = this.sizes.get(id)!
      const whole = Array.from({ length: size }, (_, place) => (id << ID_SHIFT) | place)
      expect(this.stream.slice(at, at + size)).toEqual(whole)
      this.sizes.delete(id)
      at += size
    }
    expect(this.sizes.size).toBe(0)
    this.pipe.dispose()
  }
}

/** Open a writer, unless its slot is not free yet. */
function opened(pipe: PipeController, pid: number): PipeEndpoint | undefined {
  try {
    return pipe.retain(pid, WRITE)
  } catch {
    return undefined
  }
}

/** Every combination of one value from each list. */
function combinations<T extends readonly (readonly unknown[])[]>(
  ...lists: T
): { [K in keyof T]: T[K][number] }[] {
  let rows: unknown[][] = [[]]
  for (const list of lists) rows = rows.flatMap((row) => list.map((value) => row.concat([value])))
  return rows as { [K in keyof T]: T[K][number] }[]
}

const BEFORE_PUBLICATION: readonly PipePausePoint[] = [
  "write.loaded",
  "write.record",
  "map.loaded",
  "pool.admitted",
  "write.reserved",
  "write.copied",
]
/** Writers as process ids, which pick their slots. Slots from 31 share the mask's overflow bit. */
const LAYOUTS = [
  { name: "separate slots", maxWriters: 16, late: 4, newer: 2, third: 5 },
  { name: "slots in the overflow bit", maxWriters: 40, late: 31, newer: 33, third: 35 },
  { name: "one slot in the overflow bit", maxWriters: 40, late: 4, newer: 35, third: 36 },
  { name: "the last slot with its own bit", maxWriters: 40, late: 30, newer: 31, third: 2 },
  { name: "a slot used again", maxWriters: 2, late: 4, newer: 3, third: 5 },
] as const

/** The late writer has its ticket and stops; the others write, close and read meanwhile. */
function stoppedWriter(
  relay: boolean,
  layout: (typeof LAYOUTS)[number],
  point: PipePausePoint,
  act: { taken: number; closes: boolean; earlier: boolean; third: boolean },
): boolean {
  const writes = new Writes(relay, layout.maxWriters)
  const late = writes.pipe.retain(layout.late, WRITE)
  const newer = writes.pipe.retain(layout.newer, WRITE)
  writes.start()
  if (act.earlier) writes.put(late, 2)
  let stopped = false
  writing.pause(point, () => {
    stopped = true
    writes.put(newer, 2)
    if (act.closes) newer.close()
    const third = act.third ? opened(writes.pipe, layout.third) : undefined
    if (third) writes.put(third, 3)
    third?.close()
    if (act.taken) writes.take(act.taken)
  })
  writes.put(writing.adopt(late), 2)
  writing.clear()
  late.close()
  newer.close()
  writes.expectEnd()
  return stopped
}

for (const mode of ["direct", "relay"] as const)
  describe(`a ${mode} pipe with a writer stopped between its ticket and its bytes`, () => {
    for (const layout of LAYOUTS)
      test(layout.name, () => {
        let stopped = 0
        const orders = combinations(
          BEFORE_PUBLICATION,
          [0, 1, 2, 3],
          [false, true],
          [false, true],
          [false, true],
        )
        for (const [point, taken, closes, earlier, third] of orders)
          if (stoppedWriter(mode === "relay", layout, point, { taken, closes, earlier, third }))
            stopped++
        expect(stopped).toBeGreaterThan(orders.length / 2)
      })
  })

const SLOTS = [
  { name: "separate slots", maxWriters: 16, pids: [2, 3, 5] },
  { name: "slots in the overflow bit", maxWriters: 40, pids: [2, 33, 35] },
  { name: "a slot used again", maxWriters: 2, pids: [2, 3, 4] },
] as const
const ACTS: Readonly<
  Record<string, (writes: Writes, writers: readonly PipeEndpoint[], next: number) => void>
> = {
  "opens, writes and closes": (writes, _writers, next) => {
    const end = opened(writes.pipe, next)
    if (end) writes.put(end, 3)
    end?.close()
  },
  writes: (writes, writers) => writes.put(writers.at(-1)!, 3),
  "writes, then all close": (writes, writers) => {
    writes.put(writers.at(-1)!, 3)
    for (const end of writers) end.close()
  },
  "closes with all others": (_writes, writers) => {
    for (const end of writers) end.close()
  },
  "closes and another takes its slot": (writes, writers, next) => {
    writers[0]!.close()
    const end = opened(writes.pipe, next)
    if (end) for (const size of [2, 3]) writes.put(end, size)
    end?.close()
  },
}

describe("at every step of a direct read, a writer", () => {
  for (const [name, act] of Object.entries(ACTS))
    test(name, () => {
      let steps = 0
      for (const [slots, size, count] of combinations(SLOTS, [3, 5, 64], [1, 2]))
        for (let step = 1, reached = true; reached; step++) {
          reached = false
          const writes = new Writes(false, slots.maxWriters)
          const writers = slots.pids.slice(0, count).map((pid) => writes.pipe.retain(pid, WRITE))
          for (let n = 0; n < 4; n++) writes.put(writers[n % count]!, 2 + (n % 3))
          const most = Math.min(size, writes.left)
          const reader = reading.adopt(writes.reader)
          const got = eachStep(
            reading,
            (n) => {
              if (n !== step) return
              reached = true
              steps++
              act(writes, writers, slots.pids[2])
            },
            () => writes.take(size, reader),
          )
          // Nobody else reads, so the read gets at least what was there when it began.
          expect(got).toBeGreaterThanOrEqual(most)
          for (const end of writers) end.close()
          writes.expectEnd()
        }
      expect(steps).toBeGreaterThan(200)
    })
})
