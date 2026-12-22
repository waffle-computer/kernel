import { afterEach, expect, test } from "bun:test"
import { createSharedFilesystemWith, type SharedFilesystem } from "../browser/shared-fs.js"
import { BLOCK_SIZE } from "../vfs/types.js"
import { OPEN_INTENT_BYTES } from "../vfs/diskfs/format.js"
import { OpfsIoWorkerEngine, type OpfsIoRequest } from "../vfs/diskfs/opfs-io-worker.js"
import { DISKFS_OPFS_META, OpfsIoKind, opfsExtentFileName } from "../vfs/diskfs/opfs-layout.js"
import { STORAGE_PROGRESS_EVENT, type KernelWorkerNotification } from "../vfs/worker/protocol.js"
import { installFakeBrowserStorage } from "./fixtures/fake-browser-storage.js"
import { manualClock } from "./fixtures/manual-clock.js"
import { TestOpfsWorker } from "./fixtures/opfs-worker.js"
import { kernelWorkerClass } from "./fixtures/runtime-kernel-worker.js"

const LIMIT_MS = 10_000
/** Two of these outlast the limit; one does not. */
const SLOW_CALL_MS = 6_000
const FILE = "/saved.txt"

const teardown: (() => unknown)[] = []
afterEach(async () => {
  for (const step of teardown.splice(0).toReversed()) await step()
})

/** Let every message already posted arrive, and every message those cause. */
async function messagesArrive(): Promise<void> {
  for (let turn = 0; turn < 20; turn++) await new Promise((resolve) => setImmediate(resolve))
}

function slowDisk() {
  const time = manualClock()
  const storage = installFakeBrowserStorage()
  teardown.push(() => storage.restore())
  /** A storage call that takes `ms`, during which the page and the kernel go on running. */
  const call = async (ms: number): Promise<void> => {
    await messagesArrive()
    time.advance(ms)
  }
  return { time, storage, call }
}

function openFilesystem({ clock }: ReturnType<typeof manualClock>) {
  const progress: KernelWorkerNotification[] = []
  let stops = 0
  class ObservedKernel extends kernelWorkerClass({ onStop: () => stops++ }) {
    override deliver(data: unknown): void {
      const event = data as KernelWorkerNotification
      if (event.type === STORAGE_PROGRESS_EVENT) progress.push(event)
      super.deliver(data)
    }
  }
  const filesystem = createSharedFilesystemWith(
    {
      storage: "opfs",
      name: "slow",
      shutdownTimeoutMs: LIMIT_MS,
      worker: () => new ObservedKernel() as unknown as Worker,
      opfsIo: () => new TestOpfsWorker(clock.now).asWorker(),
    },
    { shutdownClock: clock },
  )
  teardown.push(() => filesystem.dispose().catch(() => {}))
  return { filesystem, progress, stops: () => stops }
}

function failureOf(filesystem: SharedFilesystem): Promise<unknown> {
  return filesystem.dispose().then(
    () => undefined,
    (error: unknown) => error,
  )
}

test("a disk that needs longer than the limit in all, but not for one call, saves at disposal", async () => {
  const { time, storage, call } = slowDisk()
  const { filesystem, progress } = openFilesystem(time)
  await filesystem.ready()
  storage.hooks.onGetFile = () => call(SLOW_CALL_MS)
  storage.hooks.onOpenSyncAccessHandle = () => call(SLOW_CALL_MS)
  await filesystem.writeFile(FILE, "saved")
  // Until disposal nothing times the kernel, so progress stays inside it.
  expect(progress).toEqual([])

  const started = time.clock.now()
  await filesystem.dispose()
  expect(time.clock.now() - started).toBeGreaterThan(LIMIT_MS)
  expect(progress.length).toBeGreaterThan(0)

  storage.hooks.onGetFile = undefined
  storage.hooks.onOpenSyncAccessHandle = undefined
  const reopened = openFilesystem(time).filesystem
  await reopened.ready()
  expect(new TextDecoder().decode(await reopened.readFile(FILE))).toBe("saved")
  await reopened.dispose()
})

test("a disk that stops after some progress fails disposal once the limit passes", async () => {
  const { time, storage, call } = slowDisk()
  const { filesystem, stops } = openFilesystem(time)
  await filesystem.ready()
  await filesystem.writeFile(FILE, "unsaved")
  const stuck = Promise.withResolvers<void>()
  storage.hooks.onGetFile = () => call(SLOW_CALL_MS)
  storage.hooks.onOpenSyncAccessHandle = () => {
    stuck.resolve()
    return new Promise<never>(() => {})
  }
  let settled = false
  const failure = failureOf(filesystem).finally(() => (settled = true))
  await stuck.promise
  await messagesArrive()

  time.advance(LIMIT_MS - 1)
  await messagesArrive()
  expect(settled).toBe(false)
  expect(stops()).toBe(0)

  time.advance(1)
  expect(await failure).toMatchObject({
    code: "OWNER_LOST",
    message: expect.stringMatching(/writes it had not synced may be lost/),
  })
  expect(stops()).toBe(1)
})

test("one storage call longer than the limit fails disposal, though it would have finished", async () => {
  const { time, storage, call } = slowDisk()
  const { filesystem } = openFilesystem(time)
  await filesystem.ready()
  await filesystem.writeFile(FILE, "unsaved")
  storage.hooks.onOpenSyncAccessHandle = () => call(LIMIT_MS)
  expect(await failureOf(filesystem)).toMatchObject({ code: "OWNER_LOST" })
})

type EngineRequest = OpfsIoRequest extends infer Request
  ? Request extends OpfsIoRequest
    ? Omit<Request, "id" | "incarnation">
    : never
  : never

test.each([
  ["a slow disk reports each flushed extent before the next one", SLOW_CALL_MS],
  ["a fast disk reports nothing", 1],
])("inside one checkpoint, %s", async (_name, flushMs) => {
  const { time, storage } = slowDisk()
  const events: string[] = []
  const engine = new OpfsIoWorkerEngine((notice) => events.push(notice.type), time.clock.now)
  let id = 0
  const request = async (body: EngineRequest) => {
    const { response } = await engine.handle({ ...body, id: ++id, incarnation: 1 } as OpfsIoRequest)
    expect(response).toMatchObject({ ok: true })
  }
  const extents = [0, 1, 2]
  await request({
    kind: OpfsIoKind.OPEN,
    dirName: "checkpoint",
    create: true,
    readOnly: false,
    maxHandles: 8,
    handoffMs: 0,
    openToken: new ArrayBuffer(OPEN_INTENT_BYTES),
  })
  await request({
    kind: OpfsIoKind.WRITE_RUNS,
    runs: extents.map((extent) => ({ extent, startBlock: 0, bytes: new ArrayBuffer(BLOCK_SIZE) })),
    createExtents: extents,
  })
  events.length = 0
  storage.hooks.flush = (name) => {
    events.push(name)
    time.advance(flushMs)
  }
  await request({
    kind: OpfsIoKind.PUBLISH_ROOT,
    expectedSequence: "0",
    slot: 0,
    bytes: new ArrayBuffer(BLOCK_SIZE),
  })
  const reported = flushMs === SLOW_CALL_MS ? ["storage-progress"] : []
  expect(events).toEqual(
    extents
      .flatMap((extent) => [opfsExtentFileName(extent)].concat(reported))
      .concat(DISKFS_OPFS_META),
  )
})
