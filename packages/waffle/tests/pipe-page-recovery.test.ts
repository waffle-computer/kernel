import { afterEach, expect, test } from "bun:test"
import { PipeDirection } from "../core/slot-kind.js"
import {
  attachPipePublicationRegistry,
  pipeRingOffset,
  pipeSharedPagesInUse,
  type PipeController as ProductionPipeController,
} from "../proc/pipes.js"
import { auditPipePages, PipeRealm } from "./fixtures/pipe-interleave.ts"
import { isolatedPipes } from "./fixtures/pipes-intrinsics.ts"

// Every page outside a ring's unread window must return to the pipe's shared pool, whichever
// path left it behind: a failed publication, a reader stopped after its consuming CAS, or a reused slot.
const { pipes, hooks } = isolatedPipes()
const { PipeController, PipeErrno } = pipes
type PipeController = ProductionPipeController
type Endpoint = ReturnType<PipeController["retain"]>

const controllers: PipeController[] = []
afterEach(() => {
  for (const controller of controllers.splice(0)) controller.dispose()
})
function controller(options: ConstructorParameters<typeof PipeController>[0] = {}) {
  const pipe = new PipeController(options)
  controllers.push(pipe)
  return pipe
}
function shared(endpoint: Endpoint) {
  return pipeSharedPagesInUse(endpoint.handle())
}
const none = { bytes: 0, records: 0 }
function duringCopyIn(buffer: SharedArrayBuffer, during: () => void): () => boolean {
  const copy = hooks.typedArrayCopy
  let fired = false
  hooks.typedArrayCopy = (target, offset, source, begin, end) => {
    if (!fired && target.buffer === buffer) {
      fired = true
      during()
    }
    copy(target, offset, source, begin, end)
  }
  return () => {
    hooks.typedArrayCopy = copy
    return fired
  }
}

test("a writer revoked during its copy returns the pages it mapped", () => {
  const pipe = controller()
  const reader = pipe.retain(1, "read"),
    writer = pipe.retain(2, "write")
  const restore = duringCopyIn(reader.handle().buffer, () => pipe.revoke(2))
  try {
    expect(writer.tryWrite([new Uint8Array(65536)])).toBe(-PipeErrno.BADF)
  } finally {
    expect(restore()).toBe(true)
  }
  expect(shared(reader)).toEqual(none)
})

function message(worker: Worker): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("pipe page worker timed out")), 10000)
    worker.addEventListener(
      "message",
      (event) => {
        clearTimeout(timer)
        resolve(event.data)
      },
      { once: true },
    )
    worker.addEventListener(
      "error",
      (event) => {
        clearTimeout(timer)
        reject(event.error ?? new Error(event.message))
      },
      { once: true },
    )
  })
}
/** Start a real Worker reading `endpoint`. It stops for good after its consuming CAS on the
 * writer's ring, before returning pages. */
async function stoppedAfterConsume(endpoint: Endpoint): Promise<Worker> {
  const child = new Worker(new URL("./fixtures/pipe-page-worker.ts", import.meta.url))
  const handle = endpoint.handle()
  const ready = message(child)
  child.postMessage({
    handle: structuredClone(handle),
    gate: new Int32Array(new SharedArrayBuffer(4)),
  })
  expect(await ready).toBe("ready")
  return child
}

test("a direct reader Worker terminated after its consuming CAS leaks no pages", async () => {
  const pipe = controller({ maxWriters: 1 })
  const reader = pipe.retain(1, "read"),
    writer = pipe.retain(2, "write")
  expect(writer.tryWrite([new Uint8Array(65536)])).toBe(65536)
  expect(shared(reader).bytes).toBe(15)
  const consumed = stoppedAfterConsume(reader)
  const child = await consumed
  try {
    expect(await message(child)).toBe("consumed")
  } finally {
    await child.terminate()
  }
  pipe.revoke(1)
  const survivor = pipe.retain(5, "read")
  writer.close()
  // The replacement writer reuses the slot; nothing the dead reader passed stays mapped.
  const next = pipe.retain(3, "write")
  expect(survivor.tryRead([new Uint8Array(1)])).toBe(-PipeErrno.AGAIN)
  expect(next.handle().slot).toBe(writer.handle().slot)
  expect(shared(next)).toEqual(none)
}, 20000)

test("an inherited reader Worker terminated after its consuming CAS leaks no pages", async () => {
  const pipe = controller()
  const host = pipe.retain(1, "read")
  const doomed = host.forProcess(2),
    live = host.forProcess(3)
  const writer = pipe.retain(4, "write")
  const child = await stoppedAfterConsume(doomed)
  try {
    expect(writer.tryWrite([new Uint8Array(65536)])).toBe(65536)
    const consumed = message(child)
    expect(await consumed).toBe("consumed")
  } finally {
    await child.terminate()
  }
  pipe.revoke(2)
  doomed.close()
  host.close()
  expect(writer.tryWrite([new Uint8Array(65536)])).toBe(65536)
  expect(live.tryRead([new Uint8Array(65536)])).toBe(65536)
  expect(shared(live)).toEqual(none)
}, 20000)

const RECORD_SHIFT = 34n
const ALLOCATED_BIT = 1n << 33n
const CAPACITY = 65536
const WRAPS_BYTES = 2 ** 32
const LAST_RECORD_LAP = 0x1ffffc00
const RECORD_CAPACITY = 1024
const RECORDS_PER_PAGE = 64

function cursorCell(endpoint: Endpoint, offset: number): BigInt64Array {
  const handle = endpoint.handle()
  const mapped = Atomics.load(new Int32Array(handle.buffer, pipeRingOffset(handle) + offset, 1), 0)
  return attachPipePublicationRegistry(handle.registry).canonical(mapped - 1)
}

for (const point of ["read.committed", "release.page"] as const) {
  for (const revokeReader of [true, false]) {
    test(`a ${revokeReader ? "revoked" : "stalled"} reader paused at ${point} cannot unmap wrapped payload pages`, () => {
      const pipe = controller({ maxWriters: 1, capacity: CAPACITY })
      const readerA = pipe.retain(1, PipeDirection.READ)
      const readerB = pipe.retain(2, PipeDirection.READ)
      const writer = pipe.retain(3, PipeDirection.WRITE)
      const realmA = new PipeRealm()
      const pausedA = realmA.adopt(readerA)
      const chunk = new Uint8Array(CAPACITY)
      const drain = new Uint8Array(CAPACITY)
      const distinct = new Uint8Array(CAPACITY)
      for (let i = 0; i < distinct.length; i++) distinct[i] = (i * 31 + 7) & 0xff

      expect(writer.tryWrite([chunk])).toBe(CAPACITY)
      // For release.page, pause on the last page (hit 16), which is the writer's reserved page
      // and therefore reuses the exact same physical ID after wrap.
      const hit = point === "release.page" ? 16 : 1
      realmA.pause(
        point,
        () => {
          if (revokeReader) pipe.revoke(1)
          for (let left = WRAPS_BYTES - CAPACITY; left > 0; left -= CAPACITY) {
            if (writer.tryWrite([chunk]) !== CAPACITY || readerB.tryRead([drain]) !== CAPACITY)
              throw new Error("wrap stream failed")
          }
          expect(writer.tryWrite([distinct])).toBe(CAPACITY)
        },
        hit,
      )

      const first = new Uint8Array(CAPACITY)
      expect(pausedA.tryRead([first])).toBe(CAPACITY)
      expect(realmA.settled).toBe(true)
      expect(auditPipePages(readerB.handle())).toEqual([])
      // Every unread page (15 shared + 1 reserved) must remain mapped before reading.
      expect(shared(readerB).bytes).toBe(15)
      const handle = writer.handle()
      const entries = new BigInt64Array(handle.buffer, pipeRingOffset(handle) + 48, 16)
      for (let page = 0; page < 16; page++)
        expect(Number(Atomics.load(entries, page) & 0xffffn)).toBeGreaterThan(0)

      const got = new Uint8Array(CAPACITY)
      expect(readerB.tryRead([got])).toBe(CAPACITY)
      expect(got).toEqual(distinct)
      expect(readerB.tryRead([got])).toBe(-PipeErrno.AGAIN)
      expect(auditPipePages(readerB.handle())).toEqual([])
    }, 30000)
  }

  test(`a revoked reader paused at ${point} cannot unmap wrapped record pages`, () => {
    const pipe = controller({ maxWriters: 1, capacity: CAPACITY })
    const readerA = pipe.retain(1, PipeDirection.READ)
    const readerB = pipe.retain(2, PipeDirection.READ)
    const writer = pipe.retain(3, PipeDirection.WRITE)
    const realmA = new PipeRealm()
    const pausedA = realmA.adopt(readerA)
    const one = Uint8Array.of(1)
    const sink = new Uint8Array(1)

    // Consume the first 63 records so record 63 is the last entry on record page 0.
    for (let i = 0; i < RECORDS_PER_PAGE - 1; i++) {
      expect(writer.tryWrite([one])).toBe(1)
      expect(readerB.tryRead([sink])).toBe(1)
    }
    expect(writer.tryWrite([one])).toBe(1)
    const distinct = Uint8Array.of(0x5a, 0xa5, 0x3c)

    realmA.pause(point, () => {
      pipe.revoke(1)
      // Jump the drained writer/consumer cursors to the start of the last record lap,
      // then stream 1024 records through B so every record page wraps cleanly back to lap 0.
      expect(readerB.tryRead([sink])).toBe(-PipeErrno.AGAIN)
      const published = cursorCell(writer, 24)
      const consumed = cursorCell(writer, 28)
      const bytes = Atomics.load(published, 0) & 0xffffffffn
      const jumped = ALLOCATED_BIT | (BigInt(LAST_RECORD_LAP) << RECORD_SHIFT) | bytes
      Atomics.store(published, 0, jumped)
      Atomics.store(consumed, 0, jumped)
      for (let i = 0; i < RECORD_CAPACITY; i++) {
        if (writer.tryWrite([one]) !== 1 || readerB.tryRead([sink]) !== 1)
          throw new Error("record wrap stream failed")
      }
      expect(writer.tryWrite([distinct])).toBe(distinct.length)
    })

    expect(pausedA.tryRead([sink])).toBe(1)
    expect(realmA.settled).toBe(true)
    expect(auditPipePages(readerB.handle())).toEqual([])
    const handle = writer.handle()
    const recordEntry = new BigInt64Array(handle.buffer, pipeRingOffset(handle) + 48 + 16 * 8, 1)
    expect(Number(Atomics.load(recordEntry, 0) & 0xffffn)).toBeGreaterThan(0)

    const got = new Uint8Array(distinct.length)
    expect(readerB.tryRead([got])).toBe(distinct.length)
    expect(got).toEqual(distinct)
    expect(readerB.tryRead([got])).toBe(-PipeErrno.AGAIN)
    expect(auditPipePages(readerB.handle())).toEqual([])
  }, 30000)
}
