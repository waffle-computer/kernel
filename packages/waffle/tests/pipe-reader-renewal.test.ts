import { afterEach, expect, test } from "bun:test"
import { PipeDirection } from "../core/slot-kind.js"
import { STOP } from "../proc/pipe/cursor-word.js"
import {
  PipeController,
  PipeErrno,
  PipePublicationRegistry,
  pipeRingOffset,
  type PipeEndpoint,
} from "../proc/pipes.js"
import { PipeRealm } from "./fixtures/pipe-interleave.ts"
import { workerMessage } from "./fixtures/worker-message.ts"

const { READ, WRITE } = PipeDirection
const controllers: PipeController[] = []
afterEach(() => {
  for (const controller of controllers.splice(0)) controller.dispose()
})

function pair(maxCells = 8) {
  const registry = new PipePublicationRegistry({ maxCells, processCapacity: 8 })
  for (let pid = 1; pid <= 8; pid++) registry.registerProcess(pid)
  const pipe = new PipeController({ registry, maxReaders: 2, maxWriters: 2, capacity: 64 })
  controllers.push(pipe)
  const reader = pipe.retain(1, READ)
  const writer = pipe.retain(2, WRITE)
  return { pipe, registry, reader, writer }
}

function mapping(end: PipeEndpoint, consumed = true) {
  const handle = end.handle()
  const words = new Int32Array(handle.buffer, pipeRingOffset(handle) + 24, 2)
  return Atomics.load(words, consumed ? 1 : 0) - 1
}

function read(end: PipeEndpoint, count: number) {
  const bytes = new Uint8Array(count)
  expect(end.tryRead([bytes])).toBe(count)
  return Array.from(bytes)
}

async function stop(reader: PipeEndpoint, point: string) {
  const worker = new Worker(new URL("./fixtures/pipe-reuse-worker.ts", import.meta.url))
  try {
    const paused = workerMessage(worker)
    const gate = new Int32Array(new SharedArrayBuffer(4))
    worker.postMessage({ operation: "hold", handle: reader.handle(), gate, point })
    expect(await paused).toBe("paused")
  } finally {
    await worker.terminate()
  }
}

function full() {
  const f = pair()
  const extra = Array.from({ length: 3 }, () => f.registry.allocate(1))
  expect(f.registry.charges).toBe(6)
  expect(() => f.registry.allocate(1)).toThrow("registry limit")
  expect(f.writer.tryWrite([Uint8Array.of(1, 2, 3)])).toBe(3)
  f.registry.revoke(8)
  return { ...f, extra }
}

for (const point of ["cell.charged", "renew.allocated", "renew.swapped", "cell.recycled"]) {
  test(`a Worker lost at ${point} strands one credit and leaves one for serial renewal`, async () => {
    const { reader, writer, registry, extra } = full()
    await stop(reader, point)
    expect(registry.charges).toBe(7)
    const holds = point === "renew.allocated" || point === "renew.swapped"
    expect(registry.cellsInUse).toBe(holds ? 7 : 6)
    for (const byte of [1, 2, 3]) {
      registry.revoke(8)
      expect(read(reader, 1)).toEqual([byte])
      expect(registry.charges).toBe(7)
    }
    for (const ref of extra) registry.leave(ref)
    writer.close()
    reader.close()
    expect(registry.charges).toBe(1)
    expect(registry.cellsInUse).toBe(holds ? 1 : 0)
  })
}

test("two losses exhaust renewal, leaving the full suffix for the next reader", async () => {
  const { reader, writer, registry, extra } = full()
  await stop(reader, "cell.charged")
  await stop(reader, "renew.allocated")
  expect(registry.charges).toBe(8)
  const target = Uint8Array.of(9)
  expect(reader.tryRead([target])).toBe(-PipeErrno.NFILE)
  expect(target[0]).toBe(9)
  expect(reader.unreadBytes()).toBe(3)
  expect(writer.unreadBytes()).toBe(3)
  registry.leave(extra.pop()!)
  expect(read(reader, 3)).toEqual([1, 2, 3])
  for (const ref of extra) registry.leave(ref)
  writer.close()
  reader.close()
  expect(registry.charges).toBe(2)
})

test("renewal exhaustion after a committed record returns the prefix", () => {
  const { pipe, reader, writer, registry } = pair()
  registry.revoke(8)
  const first = pipe.retain(3, WRITE)
  const filler = registry.allocate(1)
  const pending = [registry.allocateConsumption(true), registry.allocateConsumption(true)]
  expect(first.tryWrite([Uint8Array.of(1)])).toBe(1)
  expect(writer.tryWrite([Uint8Array.of(2)])).toBe(1)
  const target = Uint8Array.of(9, 9)
  expect(reader.tryRead([target])).toBe(1)
  expect(target).toEqual(Uint8Array.of(1, 9))
  expect(reader.tryRead([target])).toBe(-PipeErrno.NFILE)
  registry.leave(filler)
  expect(read(reader, 1)).toEqual([2])
  for (const ref of pending) registry.leave(ref)
  pipe.dispose()
  expect(registry.charges).toBe(0)
})

test("two renewers snapshot the same partial record, only the winner transfers its hold", () => {
  const { registry, reader, writer } = pair()
  const realm = new PipeRealm()
  const other = realm.adopt(reader.forProcess(3))
  expect(writer.tryWrite([Uint8Array.of(1, 2, 3, 4)])).toBe(4)
  expect(read(reader, 1)).toEqual([1])
  writer.close()
  registry.revoke(8)
  const old = mapping(writer)
  realm.pause("renew.allocated", () => {
    expect(read(reader, 2)).toEqual([2, 3])
    expect(registry.enter(old)).toBe(false)
  })
  expect(read(other, 1)).toEqual([4])
  expect(realm.settled).toBe(true)
  expect(registry.charges).toBe(4)
  reader.close()
  other.close()
  expect(registry.charges).toBe(0)
})

test("a second scan can stop a candidate before it maps, even for a closed writer", () => {
  const { registry, reader, writer } = pair()
  const realm = new PipeRealm()
  const other = realm.adopt(reader)
  expect(writer.tryWrite([Uint8Array.of(1, 2)])).toBe(2)
  expect(read(reader, 1)).toEqual([1])
  writer.close()
  registry.revoke(2)
  realm.pause("renew.allocated", () => registry.collectProcess(2))
  expect(read(other, 1)).toEqual([2])
  expect(realm.hits.get("renew.swapped")).toBe(2)
  expect(registry.charges).toBe(3)
  expect(other.tryRead([new Uint8Array(1)])).toBe(0)
})

test("retirement between snapshot and swap discards the late candidate", () => {
  const { registry, reader, writer, pipe } = pair()
  expect(writer.tryWrite([Uint8Array.of(1)])).toBe(1)
  writer.close()
  registry.revoke(8)
  const realm = new PipeRealm()
  const late = realm.adopt(reader)
  realm.pause("renew.allocated", () => {
    reader.close()
    expect(pipe.closed).toBe(true)
    expect(registry.charges).toBe(1)
  })
  const bytes = Uint8Array.of(9)
  expect(late.tryRead([bytes])).toBe(-PipeErrno.BADF)
  expect(bytes[0]).toBe(9)
  expect(realm.settled).toBe(true)
  expect(registry.charges).toBe(0)
})

test("a scan still stops a prepared read after marker reuse and an overlapping revoke", () => {
  const registry = new PipePublicationRegistry({ maxCells: 16 })
  for (const pid of [1, 2, 3, 4, 8]) registry.registerProcess(pid)
  const pipe = new PipeController({ registry, maxReaders: 2 })
  controllers.push(pipe)
  const reader = pipe.retain(1, READ)
  const old = reader.forProcess(3)
  // The scan must reach the stale marker before it reaches the writer.
  const writer = pipe.retain(2, WRITE)
  const cursor = registry.canonical(mapping(writer))
  const worker = new PipeRealm()
  const paused = worker.adopt(old)
  const killer = new PipeRealm()
  const remote = killer.pipes.attachPipePublicationRegistry(registry.handle())
  const marker = registry.canonical(mapping(old, false))
  const freeze = killer.atomics.or
  let reused = false
  killer.atomics.or = ((view: BigInt64Array, index: number, mask: bigint) => {
    const prior = freeze(view, index, mask)
    if (
      reused ||
      view.buffer !== marker.buffer ||
      view.byteOffset + index * view.BYTES_PER_ELEMENT !== marker.byteOffset
    )
      return prior
    reused = true
    const next = pipe.retain(4, READ)
    expect(next.slot).toBe(old.slot)
    expect(Atomics.load(cursor, 0) & STOP).toBe(0n)
    registry.revoke(8)
    expect(Atomics.load(cursor, 0) & STOP).toBe(STOP)
    expect(read(next, 1)).toEqual([1])
    return prior
  }) as typeof freeze
  expect(writer.tryWrite([Uint8Array.of(1, 2)])).toBe(2)
  writer.close()
  worker.pause("read.copied", () => remote.revoke(3))
  const bytes = Uint8Array.of(9)
  expect(paused.tryRead([bytes])).toBe(-PipeErrno.BADF)
  expect(bytes[0]).toBe(9)
  expect(reused).toBe(true)
  expect(read(reader, 1)).toEqual([2])
  expect(paused.tryRead([])).toBe(-PipeErrno.BADF)
})

test("a second close finishes the freeze if the first stopped after invalidating references", () => {
  const { reader, writer, registry } = pair()
  const realm = new PipeRealm()
  const end = realm.adopt(reader)
  const handle = end.handle()
  const refs = pipeRingOffset(handle) + 4
  const cas = realm.atomics.compareExchange
  realm.atomics.compareExchange = ((view: Int32Array, i: number, prior: number, next: number) => {
    const seen = cas(view, i, prior, next)
    if (view.buffer === handle.buffer && view.byteOffset === refs && seen === 1 && next === 0)
      throw new Error("interrupted")
    return seen
  }) as typeof cas
  expect(() => end.close()).toThrow("interrupted")
  const cell = registry.canonical(mapping(writer))
  expect(Atomics.load(cell, 0) & STOP).toBe(0n)
  reader.close()
  expect(Atomics.load(cell, 0) & STOP).toBe(STOP)
  expect(writer.tryWrite([Uint8Array.of(1)])).toBe(-PipeErrno.PIPE)
})

test("a failed reservation reloads a mapping another reader renewed", () => {
  const { registry, reader, extra, pipe } = full()
  const realm = new PipeRealm()
  const end = realm.adopt(reader)
  const buffer = end.handle().registry.buffer
  const pending: number[] = []
  const load = realm.atomics.load
  realm.atomics.load = ((view: Int32Array, index: number) => {
    if (view.buffer === buffer && view.byteOffset === 16) {
      realm.atomics.load = load
      expect(read(reader, 1)).toEqual([1])
      pending.push(registry.allocateConsumption(true), registry.allocateConsumption(true))
    }
    return load(view, index)
  }) as typeof load
  expect(read(end, 2)).toEqual([2, 3])
  expect(registry.charges).toBe(8)
  for (const ref of extra.concat(pending)) registry.leave(ref)
  pipe.dispose()
  expect(registry.charges).toBe(0)
})

test("a reader killed between rings cannot advance the second ring's renewed cursor", () => {
  const { registry, reader, writer, pipe } = pair(16)
  const realm = new PipeRealm()
  const child = realm.adopt(reader.forProcess(3))
  const second = pipe.retain(4, WRITE)
  expect(writer.tryWrite([Uint8Array.of(1)])).toBe(1)
  expect(second.tryWrite([Uint8Array.of(2, 3)])).toBe(2)
  realm.pause("read.committed", () => {
    registry.revoke(3)
    expect(read(reader, 1)).toEqual([2])
  })
  const target = Uint8Array.of(9, 9, 9)
  expect(child.tryRead([target])).toBe(1)
  expect(realm.settled).toBe(true)
  expect(target).toEqual(Uint8Array.of(1, 9, 9))
  expect(read(reader, 1)).toEqual([3])
})

test("a local revoke stops a late reader even after both slots are reused", () => {
  const pipe = new PipeController({ maxWriters: 1, maxReaders: 1 })
  controllers.push(pipe)
  const reader = pipe.retain(1, READ)
  const writer = pipe.retain(2, WRITE)
  const realm = new PipeRealm()
  const late = realm.adopt(reader)
  expect(writer.tryWrite([Uint8Array.of(1, 2)])).toBe(2)
  let replacement: PipeEndpoint | undefined
  realm.pause("read.copied", () => {
    pipe.revoke(reader.pid)
    replacement = pipe.retain(3, READ)
    writer.close()
    const next = pipe.retain(4, WRITE)
    expect(next.tryWrite([Uint8Array.of(3)])).toBe(1)
  })
  const target = Uint8Array.of(9)
  expect(late.tryRead([target])).toBe(-PipeErrno.BADF)
  expect(target[0]).toBe(9)
  expect(realm.settled).toBe(true)
  expect(read(replacement!, 3)).toEqual([1, 2, 3])
})

test("an already committed read survives a competing retirement of its replacement", () => {
  const { registry, reader, writer, pipe } = pair()
  const realm = new PipeRealm()
  const end = realm.adopt(reader)
  writer.tryWrite([Uint8Array.of(1, 2)])
  writer.close()
  registry.revoke(8)
  realm.pause("renew.swapped", () => {
    expect(read(reader, 1)).toEqual([1])
    reader.close()
    expect(pipe.closed).toBe(true)
    expect(registry.charges).toBe(1)
  })
  expect(end.tryRead([new Uint8Array(1)])).toBe(-PipeErrno.BADF)
  expect(realm.settled).toBe(true)
  expect(registry.charges).toBe(0)
})
