import { afterEach, describe, expect, test } from "bun:test"
import * as fc from "@shaulavo/standards/dist/fast-check.js"
import { RIGHT_FD_WRITE } from "../core/rights.js"
import { PollEvent } from "../core/wasi/poll-event.js"
import {
  PipeController,
  PipeErrno,
  PipeState,
  pipeSharedPagesInUse,
  type PipeEndpoint,
} from "../proc/pipes.js"
import { PipeRealm } from "./fixtures/pipe-interleave.ts"

/**
 * POSIX: while a pipe is reported writable and nobody else writes, a write of at most `PIPE_BUF`
 * bytes goes in whole. A pipe smaller than that takes its capacity instead.
 */
const PIPE_BUF = 4096
const CAPACITY = 65_536
const RECORDS = 1024

const controllers: PipeController[] = []
function disposeControllers(): void {
  for (const controller of controllers.splice(0)) controller.dispose()
}
afterEach(disposeControllers)

function open(writers = 1, capacity = CAPACITY, relay = false) {
  const pipe = new PipeController({ relay: "manual", capacity, maxWriters: 8 })
  controllers.push(pipe)
  const reader = pipe.retain(1, "read")
  // A second reading process turns the relay on.
  const other = relay ? reader.forProcess(2) : undefined
  const ends = Array.from({ length: writers }, (_, index) => pipe.retain(3 + index, "write"))
  return { pipe, reader, other, writers: ends, writer: ends[0]! }
}

function take(reader: PipeEndpoint, count: number): number {
  let taken = 0
  while (taken < count) {
    const result = reader.tryRead([new Uint8Array(count - taken)])
    if (result <= 0) break
    taken += result
  }
  return taken
}

/** Writable exactly while a write of `PIPE_BUF` bytes goes in. The write is made, to find out. */
function holdsContract(writer: PipeEndpoint, capacity = CAPACITY): boolean {
  const atomic = Math.min(PIPE_BUF, capacity)
  const { writable } = writer.readiness()
  const accepted = writer.tryWrite([new Uint8Array(atomic)])
  expect({ writable, accepted }).toEqual({
    writable: accepted !== -PipeErrno.AGAIN,
    accepted: writable ? atomic : -PipeErrno.AGAIN,
  })
  return writable
}

describe("a writable pipe takes a write of PIPE_BUF bytes", () => {
  test.each([
    [2048, false],
    [4096, false],
    [8192, false],
    [8192, true],
    [16_384, false],
  ])("at every fill level (capacity %i, relay %p)", (capacity, relay) => {
    const atomic = Math.min(PIPE_BUF, capacity)
    const { pipe, reader, writer } = open(1, capacity, relay)
    for (let level = 0; level <= capacity; level++) {
      if (level) expect(writer.tryWrite([new Uint8Array(level)])).toBe(level)
      expect(holdsContract(writer, capacity)).toBe(capacity - level >= atomic)
      for (let idle = 0; idle < 3;) {
        pipe.pumpRelay()
        idle = reader.tryRead([new Uint8Array(capacity)]) > 0 ? 0 : idle + 1
      }
    }
  })

  test("at the edges of every page of a default pipe", () => {
    const { reader, writer } = open()
    for (let page = 0; page <= CAPACITY; page += PIPE_BUF)
      for (const level of [page - 1, page, page + 1]) {
        if (level < 0 || level > CAPACITY) continue
        if (level) expect(writer.tryWrite([new Uint8Array(level)])).toBe(level)
        expect(holdsContract(writer)).toBe(CAPACITY - level >= PIPE_BUF)
        take(reader, CAPACITY)
      }
  })

  test("when its record slots run out before its bytes", () => {
    const { reader, writer } = open()
    for (let record = 0; record < RECORDS; record++)
      expect(writer.tryWrite([Uint8Array.of(1)])).toBe(1)
    expect(holdsContract(writer)).toBe(false)
    expect(take(reader, 1)).toBe(1)
    expect(holdsContract(writer)).toBe(true)
  })

  test("when other writers left no page for the one it would end in", () => {
    const { reader, writers } = open(3)
    const [greedy, other, third] = writers as [PipeEndpoint, PipeEndpoint, PipeEndpoint]
    while (greedy.tryWrite([new Uint8Array(CAPACITY)]) > 0);
    expect(third.tryWrite([new Uint8Array(PIPE_BUF + 1)])).toBe(PIPE_BUF + 1)
    expect(pipeSharedPagesInUse(reader.handle()).bytes).toBe(16)
    // The two reserved pages of `other` take these, and it has bytes free in the second.
    expect(other.tryWrite([new Uint8Array(PIPE_BUF)])).toBe(PIPE_BUF)
    expect(other.tryWrite([Uint8Array.of(1)])).toBe(1)
    expect(holdsContract(other)).toBe(false)
    expect(other.tryWrite([new Uint8Array(PIPE_BUF - 1)])).toBe(PIPE_BUF - 1)
    expect(holdsContract(other)).toBe(false)
  })

  test.each([
    [8192, false],
    [8192, true],
    [65_536, false],
    [65_536, true],
  ])("under any traffic of four writers (capacity %i, relay %p)", (capacity, relay) => {
    const step = fc.record({
      writer: fc.integer({ min: 0, max: 3 }),
      length: fc.oneof(
        { weight: 3, arbitrary: fc.integer({ min: 1, max: 40 }) },
        { weight: 3, arbitrary: fc.integer({ min: 1, max: PIPE_BUF }) },
        { weight: 1, arbitrary: fc.integer({ min: 1, max: capacity }) },
      ),
      // Mostly too little to keep up, so the pipe stays nearly full.
      read: fc.integer({ min: 0, max: 3000 }),
      from: fc.boolean(),
      probe: fc.integer({ min: 0, max: 3 }),
      pump: fc.boolean(),
    })
    const seen = { writable: 0, full: 0 }
    const property = fc.property(fc.array(step, { maxLength: 4000, size: "max" }), (steps) => {
      const { pipe, reader, other, writers } = open(4, capacity, relay)
      for (const { writer, length, read, from, probe, pump } of steps) {
        writers[writer]!.tryWrite([new Uint8Array(length)])
        if (read) (from && other ? other : reader).tryRead([new Uint8Array(read)])
        if (pump) pipe.pumpRelay()
        if (holdsContract(writers[probe]!, capacity)) seen.writable++
        else seen.full++
      }
    })
    fc.assert(property.afterEach(disposeControllers), { seed: 9, numRuns: 4, unbiased: true })
    expect(seen.writable).toBeGreaterThan(10)
    expect(seen.full).toBeGreaterThan(10)
  })

  test("when a reader stopped between taking bytes and giving back their pages", () => {
    for (const held of [1, PIPE_BUF - 1, PIPE_BUF, PIPE_BUF + 1, 3 * PIPE_BUF]) {
      for (const hit of [1, 2]) {
        const { reader, writers } = open(3)
        const [greedy, other] = writers as [PipeEndpoint, PipeEndpoint]
        expect(other.tryWrite([new Uint8Array(held)])).toBe(held)
        while (greedy.tryWrite([new Uint8Array(CAPACITY)]) > 0);
        const realm = new PipeRealm()
        realm.pause("release.page", () => void holdsContract(other), hit)
        realm.adopt(reader).tryRead([new Uint8Array(held)])
        holdsContract(other)
        realm.clear()
      }
    }
  })
})

describe("a reader that frees a few bytes at a time wakes the writer once enough is free", () => {
  const SIP = 100

  test("waitWritable", async () => {
    const { reader, writer } = open()
    expect(writer.tryWrite([new Uint8Array(CAPACITY)])).toBe(CAPACITY)
    let freed = 0
    let woken = -1
    const waiting = writer.waitWritable().then(() => void (woken = freed))
    while (woken < 0 && freed < CAPACITY) {
      freed += take(reader, SIP)
      await new Promise((resolve) => setTimeout(resolve, 0))
    }
    await waiting
    expect(woken).toBe(Math.ceil(PIPE_BUF / SIP) * SIP)
    expect(writer.tryWrite([new Uint8Array(PIPE_BUF)])).toBe(PIPE_BUF)
  })

  /** Read the pipe dry in sips, and note after which of them a scan finds a new edge. */
  function edges(relay: boolean, scanFull: boolean) {
    const { pipe, reader, writer } = open(1, CAPACITY, relay)
    const state = new PipeState(writer.handle())
    const scan = () => state.epollState(RIGHT_FD_WRITE)
    let last = scan().outSeq
    expect(writer.tryWrite([new Uint8Array(CAPACITY)])).toBe(CAPACITY)
    expect(writer.tryWrite([Uint8Array.of(1)])).toBe(-PipeErrno.AGAIN)
    if (scanFull) expect(scan().mask).toBe(0)
    const found: boolean[] = []
    let freed = 0
    for (let idle = 0; idle < 4;) {
      const count = reader.tryRead([new Uint8Array(SIP)])
      idle = count > 0 ? 0 : idle + 1
      freed += Math.max(0, count)
      if (relay) pipe.pumpRelay()
      const { mask, outSeq } = scan()
      expect((mask & PollEvent.POLLOUT) !== 0).toBe(writer.readiness().writable)
      if (!(mask & PollEvent.POLLOUT) || outSeq === last) continue
      last = outSeq
      found.push(writer.readiness().writable)
    }
    expect(freed).toBe(CAPACITY)
    return found
  }

  test.each([
    [false, true],
    [false, false],
    [true, true],
    [true, false],
  ])("one EPOLLET edge (relay %p, the full pipe was scanned %p)", (relay, scanFull) => {
    expect(edges(relay, scanFull)).toEqual([true])
  })

  test("a pipe filled and drained between two scans is an edge, a read alone is none", () => {
    const { reader, writer } = open()
    const state = new PipeState(writer.handle())
    const scan = () => state.epollState(RIGHT_FD_WRITE).outSeq
    expect(writer.tryWrite([new Uint8Array(10)])).toBe(10)
    expect(take(reader, 2)).toBe(2)
    const first = scan()
    expect(scan()).toBe(first)
    expect(take(reader, 3)).toBe(3)
    expect(scan()).toBe(first)
    expect(writer.tryWrite([new Uint8Array(CAPACITY)])).toBe(CAPACITY - 5)
    expect(writer.tryWrite([Uint8Array.of(1)])).toBe(-PipeErrno.AGAIN)
    take(reader, CAPACITY)
    const second = scan()
    expect(second).not.toBe(first)
    expect(scan()).toBe(second)
  })

  test("a watch added while another writer is full gets an edge when that writer closes", () => {
    const { writers } = open(2)
    const [full, other] = writers as [PipeEndpoint, PipeEndpoint]
    const state = new PipeState(other.handle())
    expect(full.tryWrite([new Uint8Array(CAPACITY)])).toBe(CAPACITY)
    const before = state.epollState(RIGHT_FD_WRITE)
    expect(before.mask).toBe(0)
    full.close()
    const after = state.epollState(RIGHT_FD_WRITE)
    expect(after.mask & PollEvent.POLLOUT).not.toBe(0)
    expect(after.outSeq).not.toBe(before.outSeq)
  })

  test("pages that only a reader's delivery gives back make an edge between two scans", () => {
    const { pipe, reader, writer } = open(1, CAPACITY, true)
    const state = new PipeState(writer.handle())
    const scan = () => state.epollState(RIGHT_FD_WRITE).outSeq
    // One delivery holds every shared page a writer may take, and the writer's ring is empty.
    expect(reader.tryRead([new Uint8Array(CAPACITY)])).toBe(-PipeErrno.AGAIN)
    expect(writer.tryWrite([new Uint8Array(CAPACITY)])).toBe(CAPACITY)
    pipe.pumpRelay()
    expect(pipeSharedPagesInUse(writer.handle()).bytes).toBe(16)
    const before = scan()
    // Its two reserved pages take these.
    expect(writer.tryWrite([new Uint8Array(2 * PIPE_BUF)])).toBe(2 * PIPE_BUF)
    expect(writer.tryWrite([new Uint8Array(PIPE_BUF)])).toBe(-PipeErrno.AGAIN)
    expect(take(reader, CAPACITY)).toBe(CAPACITY)
    expect(writer.readiness().writable).toBe(true)
    expect(scan()).not.toBe(before)
  })
})
