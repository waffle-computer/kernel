import { afterEach, expect, setDefaultTimeout, test } from "bun:test"
import { createRuntime, DurableWriteError, type Runtime } from "../index.js"
import { OpfsExtentDisk } from "../vfs/diskfs/opfs-disk.js"
import { OpfsIoErrorCode } from "../vfs/diskfs/opfs-io-errors.js"
import {
  CONTENTION_PROBE_PREFIX,
  OPEN_INTENT_BYTES,
  OpfsIoKind,
} from "../vfs/diskfs/opfs-layout.js"
import {
  DEFAULT_HANDOFF_TIMEOUT_MS,
  META_ONLY_OPFS_HANDLES,
  MIN_RUNTIME_OPFS_HANDLES,
  OpfsMessage,
} from "../vfs/diskfs/opfs-messages.js"
import {
  attachOpfsIoWorkerPort,
  OpfsIoWorkerEngine,
  type OpfsIoRequest,
} from "../vfs/diskfs/opfs-io-worker.js"
import { workspaceLockName } from "../vfs/diskfs/workspace-lock.js"
import { Errno } from "../vfs/errno.js"
import { EXTENT_SIZE } from "../vfs/diskfs/format.js"
import { RuntimeStartupStage } from "../vfs/runtime-bridge.js"
import { STARTUP_STAGE_EVENT, type KernelWorkerNotification } from "../vfs/worker/protocol.js"
import { installFakeBrowserStorage } from "./fixtures/fake-browser-storage.js"
import { TestOpfsWorker } from "./fixtures/opfs-worker.js"
import { kernelWorkerClass } from "./fixtures/runtime-kernel-worker.js"
import { SUBPROCESS_TEST_MS } from "./subprocess-caps.ts"

setDefaultTimeout(SUBPROCESS_TEST_MS)

/** The fixed windows a predecessor's handles used to be given: 3 s for meta, 1 s for extents. */
const OLD_META_WINDOW_MS = 3_000
const OLD_EXTENT_WINDOW_MS = 1_000
/** How far past an old window a stale handle stays held. */
const PAST_WINDOW_MS = 250
/** A budget short enough that a handle held for good fails the test quickly. */
const FAST_HANDOFF_MS = 60
/** How many attempts a briefly stale handle refuses before it lets go. */
const BRIEF_REFUSALS = 3

/** Shorter than the default handoff budget, so disposal must not wait the budget out. */
const SHORT_SHUTDOWN_MS = 2_000
const CONTENTION = "NoModificationAllowedError"
const INVALID_STATE = "InvalidStateError"

const cleanup: (() => unknown)[] = []
afterEach(async () => {
  for (const stop of cleanup.splice(0).toReversed())
    await Promise.resolve()
      .then(stop)
      .catch(() => {})
})

type FakeStorage = ReturnType<typeof installFakeBrowserStorage>

function withBrowserStorage(): FakeStorage {
  const storage = installFakeBrowserStorage()
  cleanup.push(() => storage.restore())
  return storage
}

/** Make the fake engine report contention as WebKit does. */
function reportContentionAsWebKit(storage: FakeStorage): void {
  storage.hooks.contentionError = () =>
    new DOMException("The object is in an invalid state.", INVALID_STATE)
}

// Settle through `.then`: Bun's `expect(promise).rejects` does not pump Worker replies.
function rejection(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(
    () => new Error("expected a rejection"),
    (error: unknown) => error,
  )
}

type RuntimeOptions = NonNullable<Parameters<typeof createRuntime>[0]>

function namedRootRuntime(name: string, options: Omit<RuntimeOptions, "workers"> = {}): Runtime {
  const Kernel = kernelWorkerClass()
  const runtime = createRuntime({
    filesystem: { storage: "opfs", name },
    workspaceOwnership: { onBusy: "error", reloadGraceMs: 15 },
    ...options,
    workers: {
      fs: () => new Kernel() as unknown as Worker,
      opfsIo: () => new TestOpfsWorker().asWorker(),
    },
  })
  cleanup.push(() => runtime.dispose())
  return runtime
}

interface StaleHandle {
  readonly attempts: () => number
  /** Settles at the first attempt to open the file. */
  readonly tried: Promise<void>
  release(): void
}

/**
 * Fail sync handle opens on `path` with `name`, as a predecessor's handle would, `refusals` times
 * or until `release` runs.
 */
function refuseSyncHandle(
  storage: FakeStorage,
  path: string,
  { name = CONTENTION, refusals = Number.POSITIVE_INFINITY } = {},
): StaleHandle {
  let left = refusals
  let attempts = 0
  const tried = Promise.withResolvers<void>()
  storage.hooks.onOpenSyncAccessHandle = (opened) => {
    if (opened !== path) return
    attempts += 1
    tried.resolve()
    if (left <= 0) return
    left -= 1
    throw new DOMException("held by a stale handle", name)
  }
  return {
    attempts: () => attempts,
    tried: tried.promise,
    release: () => {
      left = 0
    },
  }
}

function releaseAfter(stale: StaleHandle, ms: number): void {
  const timer = setTimeout(() => stale.release(), ms)
  cleanup.push(() => clearTimeout(timer))
}

/** Counts contention probes and the sync handles open at once. */
function watchHandles(storage: FakeStorage): { probes(): number; peak(): number } {
  let probes = 0
  let live = 0
  let peak = 0
  storage.hooks.onGetFile = (path, create) => {
    if (create && path.startsWith(CONTENTION_PROBE_PREFIX)) probes += 1
  }
  storage.hooks.onSyncHandleOpened = () => {
    live += 1
    peak = Math.max(peak, live)
  }
  storage.hooks.close = () => {
    live -= 1
  }
  return { probes: () => probes, peak: () => peak }
}

async function probeFilesLeft(storage: FakeStorage): Promise<string[]> {
  const names: string[] = []
  for await (const [name] of storage.opfs.entries()) {
    if (name.startsWith(CONTENTION_PROBE_PREFIX)) names.push(name)
  }
  return names
}

type OpenRequest = Extract<OpfsIoRequest, { readonly kind: typeof OpfsIoKind.OPEN }>

function openRequest(id: number, dirName: string, options: Partial<OpenRequest> = {}): OpenRequest {
  return {
    id,
    incarnation: 1,
    kind: OpfsIoKind.OPEN,
    dirName,
    create: true,
    readOnly: false,
    maxHandles: MIN_RUNTIME_OPFS_HANDLES,
    handoffMs: DEFAULT_HANDOFF_TIMEOUT_MS,
    openToken: new ArrayBuffer(OPEN_INTENT_BYTES),
    ...options,
  }
}

async function answer(io: OpfsIoWorkerEngine, request: OpfsIoRequest) {
  return (await io.handle(request)).response
}

/** Messages from an I/O Worker port, taken in order. */
function inbox(port: MessagePort): () => Promise<unknown> {
  const queued: unknown[] = []
  const waiting: ((message: unknown) => void)[] = []
  port.onmessage = ({ data }: MessageEvent<unknown>) => {
    const take = waiting.shift()
    if (take) take(data)
    else queued.push(data)
  }
  return () => {
    if (queued.length > 0) return Promise.resolve(queued.shift())
    const next = Promise.withResolvers<unknown>()
    waiting.push(next.resolve)
    return next.promise
  }
}

function ioChannel(): MessageChannel {
  const channel = new MessageChannel()
  cleanup.push(() => channel.port1.close())
  attachOpfsIoWorkerPort(channel.port2)
  return channel
}

test("a stale meta handle held past the old metadata window is waited out and startup succeeds", async () => {
  const storage = withBrowserStorage()
  const stale = refuseSyncHandle(storage, "waffle-disks/slow-meta-ws/meta")
  releaseAfter(stale, OLD_META_WINDOW_MS + PAST_WINDOW_MS)
  const runtime = namedRootRuntime("slow-meta-ws")
  await runtime.filesystem.ready()
  expect(stale.attempts()).toBeGreaterThan(1)
  await runtime.filesystem.writeFile("/after-handoff.txt", "ok")
  expect(new TextDecoder().decode(await runtime.filesystem.readFile("/after-handoff.txt"))).toBe(
    "ok",
  )
})

test("a stale e0 handle held past the old extent window is waited out and startup succeeds", async () => {
  const storage = withBrowserStorage()
  const stale = refuseSyncHandle(storage, "waffle-disks/slow-extent-ws/e0")
  releaseAfter(stale, OLD_EXTENT_WINDOW_MS + PAST_WINDOW_MS)
  const runtime = namedRootRuntime("slow-extent-ws")
  await runtime.filesystem.ready()
  expect(stale.attempts()).toBeGreaterThan(1)
})

test("startup reports lock-waiting, lock-acquired, storage-handoff and storage-ready in order", async () => {
  const storage = withBrowserStorage()
  const holder = Promise.withResolvers<void>()
  void storage.locks.request(workspaceLockName("stage-ws"), {}, () => holder.promise)
  cleanup.push(() => holder.resolve())
  const stale = refuseSyncHandle(storage, "waffle-disks/stage-ws/meta")
  const stages: [RuntimeStartupStage, unknown][] = []
  const runtime = namedRootRuntime("stage-ws", {
    workspaceOwnership: { onBusy: "wait" },
    onStartupStage: (stage, detail) => {
      stages.push([stage, detail])
      if (stage === RuntimeStartupStage.LockWaiting) holder.resolve()
      if (stage === RuntimeStartupStage.StorageHandoff) stale.release()
    },
  })
  await runtime.filesystem.ready()
  expect(stages).toEqual([
    [RuntimeStartupStage.Opening, undefined],
    [RuntimeStartupStage.LockWaiting, undefined],
    [RuntimeStartupStage.LockAcquired, undefined],
    [
      RuntimeStartupStage.StorageHandoff,
      {
        name: CONTENTION,
        message: "held by a stale handle",
        file: "waffle-disks/stage-ws/meta",
      },
    ],
    [RuntimeStartupStage.StorageReady, undefined],
    [RuntimeStartupStage.Ready, undefined],
  ])
})

test("a free lock and free files report no wait stages", async () => {
  withBrowserStorage()
  const stages: RuntimeStartupStage[] = []
  const runtime = namedRootRuntime("quiet-ws", { onStartupStage: (stage) => stages.push(stage) })
  await runtime.filesystem.ready()
  expect(stages).toEqual([
    RuntimeStartupStage.Opening,
    RuntimeStartupStage.LockAcquired,
    RuntimeStartupStage.StorageReady,
    RuntimeStartupStage.Ready,
  ])
})

test("a late extent is waited out within the budget when it is first touched", async () => {
  const storage = withBrowserStorage()
  const io = new OpfsIoWorkerEngine()
  expect(await answer(io, openRequest(1, "late-e7-ws", { maxHandles: 4 }))).toMatchObject({
    ok: true,
  })
  const stale = refuseSyncHandle(storage, "waffle-disks/late-e7-ws/e7", {
    refusals: BRIEF_REFUSALS,
  })
  expect(
    await answer(io, { id: 2, incarnation: 1, kind: OpfsIoKind.PROVISION, extent: 7 }),
  ).toMatchObject({ ok: true })
  expect(stale.attempts()).toBe(BRIEF_REFUSALS + 1)
  expect(await answer(io, { id: 3, incarnation: 1, kind: OpfsIoKind.CLOSE })).toMatchObject({
    ok: true,
  })
})

test("where contention is NoModificationAllowedError, InvalidStateError fails at once with EIO", async () => {
  const storage = withBrowserStorage()
  const watch = watchHandles(storage)
  const stale = refuseSyncHandle(storage, "waffle-disks/chromium-ws/meta", { name: INVALID_STATE })
  const io = new OpfsIoWorkerEngine()
  expect(await answer(io, openRequest(1, "chromium-ws"))).toMatchObject({
    ok: false,
    code: OpfsIoErrorCode.EIO,
    detail: {
      name: INVALID_STATE,
      message: "held by a stale handle",
      file: "waffle-disks/chromium-ws/meta",
    },
  })
  expect(stale.attempts()).toBe(1)
  expect(watch.probes()).toBe(1)
  expect(await probeFilesLeft(storage)).toEqual([])
})

test("where contention is InvalidStateError, a stale handle is waited out, probing once", async () => {
  const storage = withBrowserStorage()
  reportContentionAsWebKit(storage)
  const watch = watchHandles(storage)
  const stale = refuseSyncHandle(storage, "waffle-disks/webkit-ws/meta", { name: INVALID_STATE })
  const handoffs: unknown[] = []
  const runtime = namedRootRuntime("webkit-ws", {
    onStartupStage: (stage, detail) => {
      if (stage !== RuntimeStartupStage.StorageHandoff) return
      handoffs.push(detail)
      stale.release()
    },
  })
  await runtime.filesystem.ready()
  expect(handoffs).toEqual([
    { name: INVALID_STATE, message: "held by a stale handle", file: "waffle-disks/webkit-ws/meta" },
  ])
  expect(watch.probes()).toBe(1)
  expect(await probeFilesLeft(storage)).toEqual([])
})

test("where contention is InvalidStateError, a handle held for good is STORAGE_HANDOFF_TIMEOUT", async () => {
  const storage = withBrowserStorage()
  reportContentionAsWebKit(storage)
  refuseSyncHandle(storage, "waffle-disks/webkit-stuck-ws/meta", { name: INVALID_STATE })
  const runtime = namedRootRuntime("webkit-stuck-ws", {
    workspaceOwnership: { onBusy: "error", reloadGraceMs: 15, handoffTimeoutMs: FAST_HANDOFF_MS },
  })
  expect(await rejection(runtime.filesystem.ready())).toMatchObject({
    code: OpfsIoErrorCode.STORAGE_HANDOFF_TIMEOUT,
    detail: { name: INVALID_STATE, file: "waffle-disks/webkit-stuck-ws/meta" },
  })
})

test("where contention is InvalidStateError, an unreadable file's InvalidStateError is EIO", async () => {
  const storage = withBrowserStorage()
  reportContentionAsWebKit(storage)
  const stale = refuseSyncHandle(storage, "waffle-disks/unreadable-ws/meta", {
    name: INVALID_STATE,
  })
  storage.hooks.onReadFile = (path) => {
    if (path === "waffle-disks/unreadable-ws/meta") throw new DOMException("gone", "NotFoundError")
  }
  const io = new OpfsIoWorkerEngine()
  expect(await answer(io, openRequest(1, "unreadable-ws"))).toMatchObject({
    ok: false,
    code: OpfsIoErrorCode.EIO,
    detail: { name: INVALID_STATE, file: "waffle-disks/unreadable-ws/meta" },
  })
  expect(stale.attempts()).toBe(1)
})

test("a failed contention probe fails closed with EIO and is asked again next time", async () => {
  const storage = withBrowserStorage()
  reportContentionAsWebKit(storage)
  let probes = 0
  let quotaFull = true
  storage.hooks.onGetFile = (path, create) => {
    if (!create || !path.startsWith(CONTENTION_PROBE_PREFIX)) return
    probes += 1
    if (quotaFull) throw new DOMException("no room for a scratch file", "QuotaExceededError")
  }
  const meta = "waffle-disks/probe-fails-ws/meta"
  const stale = refuseSyncHandle(storage, meta, { name: INVALID_STATE })
  const io = new OpfsIoWorkerEngine()
  expect(await answer(io, openRequest(1, "probe-fails-ws"))).toMatchObject({
    ok: false,
    code: OpfsIoErrorCode.EIO,
    detail: { name: INVALID_STATE, file: meta },
  })
  expect(stale.attempts()).toBe(1)
  quotaFull = false
  const brief = refuseSyncHandle(storage, meta, { name: INVALID_STATE, refusals: BRIEF_REFUSALS })
  expect(await answer(io, openRequest(2, "probe-fails-ws"))).toMatchObject({ ok: true })
  expect(brief.attempts()).toBe(BRIEF_REFUSALS + 1)
  expect(probes).toBe(2)
  expect(await probeFilesLeft(storage)).toEqual([])
})

test("the contention probe stays inside a metadata-only handle cap", async () => {
  const storage = withBrowserStorage()
  reportContentionAsWebKit(storage)
  const io = new OpfsIoWorkerEngine()
  expect(await answer(io, openRequest(1, "meta-cap-ws"))).toMatchObject({ ok: true })
  expect(await answer(io, { id: 2, incarnation: 1, kind: OpfsIoKind.CLOSE })).toMatchObject({
    ok: true,
  })
  const watch = watchHandles(storage)
  refuseSyncHandle(storage, "waffle-disks/meta-cap-ws/meta", {
    name: INVALID_STATE,
    refusals: BRIEF_REFUSALS,
  })
  const readOnly = openRequest(3, "meta-cap-ws", {
    incarnation: 2,
    create: false,
    readOnly: true,
    maxHandles: META_ONLY_OPFS_HANDLES,
  })
  expect(await answer(io, readOnly)).toMatchObject({ ok: true })
  expect(watch.probes()).toBe(1)
  expect(watch.peak()).toBe(META_ONLY_OPFS_HANDLES)
})

test("the contention probe stays inside a two-handle cap while meta is held", async () => {
  const storage = withBrowserStorage()
  reportContentionAsWebKit(storage)
  const watch = watchHandles(storage)
  const io = new OpfsIoWorkerEngine()
  expect(await answer(io, openRequest(1, "two-cap-ws"))).toMatchObject({ ok: true })
  refuseSyncHandle(storage, "waffle-disks/two-cap-ws/e0", {
    name: INVALID_STATE,
    refusals: BRIEF_REFUSALS,
  })
  expect(
    await answer(io, { id: 2, incarnation: 1, kind: OpfsIoKind.PROVISION, extent: 0 }),
  ).toMatchObject({ ok: true })
  expect(watch.probes()).toBe(1)
  expect(watch.peak()).toBe(MIN_RUNTIME_OPFS_HANDLES)
})

test("HANDOFF_ABORT ends a wait that blocks the request FIFO with ECANCELED", async () => {
  const storage = withBrowserStorage()
  refuseSyncHandle(storage, "waffle-disks/fifo-ws/meta")
  const { port1 } = ioChannel()
  const next = inbox(port1)
  port1.postMessage(openRequest(1, "fifo-ws"))
  port1.postMessage({ id: 2, incarnation: 1, kind: OpfsIoKind.CLOSE })
  expect(await next()).toEqual({
    type: OpfsMessage.HANDOFF_WAIT,
    detail: {
      name: CONTENTION,
      message: "held by a stale handle",
      file: "waffle-disks/fifo-ws/meta",
    },
  })
  port1.postMessage({ type: OpfsMessage.HANDOFF_ABORT })
  expect(await next()).toMatchObject({
    id: 1,
    ok: false,
    code: OpfsIoErrorCode.ECANCELED,
    detail: { file: "waffle-disks/fifo-ws/meta" },
  })
  // The queued CLOSE runs next; the failed open left no volume, so it is stale.
  expect(await next()).toEqual({ type: OpfsMessage.STARTED, id: 2 })
  expect(await next()).toMatchObject({ id: 2, ok: false, code: OpfsIoErrorCode.ESTALE })
})

test("closing a mounted disk ends a handoff wait instead of queueing behind it", async () => {
  const storage = withBrowserStorage()
  const { port1 } = ioChannel()
  const disk = await OpfsExtentDisk.open({
    port: port1,
    dirName: "close-ws",
    incarnation: 1,
    maxHandles: MIN_RUNTIME_OPFS_HANDLES,
    handoffMs: DEFAULT_HANDOFF_TIMEOUT_MS,
  })
  disk.endStartup()
  const stale = refuseSyncHandle(storage, "waffle-disks/close-ws/e1")
  const provision = rejection(disk.provisionExtent(1))
  await stale.tried
  await disk.close()
  expect(disk.handlesClosed).toBe(true)
  expect(await provision).toMatchObject({ errno: Errno.ECANCELED })
})

test("aborting an open's signal during a handoff wait stops the I/O worker waiting", async () => {
  const storage = withBrowserStorage()
  refuseSyncHandle(storage, "waffle-disks/signal-ws/meta")
  const { port1 } = ioChannel()
  const stopped = Promise.withResolvers<unknown>()
  port1.addEventListener("message", ({ data }: MessageEvent<{ readonly code?: string }>) => {
    if (data.code === OpfsIoErrorCode.ECANCELED) stopped.resolve(data)
  })
  const owner = new AbortController()
  const reason = new Error("the page left")
  const open = OpfsExtentDisk.open({
    port: port1,
    dirName: "signal-ws",
    incarnation: 1,
    maxHandles: MIN_RUNTIME_OPFS_HANDLES,
    handoffMs: DEFAULT_HANDOFF_TIMEOUT_MS,
    signal: owner.signal,
    onHandoffWait: () => owner.abort(reason),
  })
  expect(await rejection(open)).toBe(reason)
  expect(await stopped.promise).toMatchObject({
    ok: false,
    detail: { file: "waffle-disks/signal-ws/meta" },
  })
})

test("aborting the ownership signal during a handoff wait rejects startup with its reason", async () => {
  const storage = withBrowserStorage()
  refuseSyncHandle(storage, "waffle-disks/abort-ws/meta")
  const owner = new AbortController()
  const reason = new Error("the page left")
  const runtime = namedRootRuntime("abort-ws", {
    workspaceOwnership: { onBusy: "error", reloadGraceMs: 15, signal: owner.signal },
    onStartupStage: (stage) => {
      if (stage === RuntimeStartupStage.StorageHandoff) owner.abort(reason)
    },
  })
  expect(await rejection(runtime.filesystem.ready())).toBe(reason)
  await runtime.dispose()
})

test("disposing a ready runtime ends a mounted volume's handoff wait at once", async () => {
  const storage = withBrowserStorage()
  const runtime = namedRootRuntime("dispose-ws", {
    filesystem: { storage: "opfs", name: "dispose-ws", shutdownTimeoutMs: SHORT_SHUTDOWN_MS },
  })
  await runtime.filesystem.ready()
  const stale = refuseSyncHandle(storage, "waffle-disks/dispose-ws/e1")
  // Past one extent, so the durable write needs e1, which a stale handle holds.
  const write = rejection(
    runtime.filesystem.writeFileDurable("/big.bin", new Uint8Array(EXTENT_SIZE + 4096)),
  )
  await stale.tried
  await runtime.dispose()
  const failure = await write
  expect(failure).toBeInstanceOf(DurableWriteError)
  expect(String(failure)).toContain(
    "Stopped waiting for another handle to release OPFS file waffle-disks/dispose-ws/e1",
  )
})

test("a stage event still in flight when startup fails never reaches the observer", async () => {
  const storage = withBrowserStorage()
  refuseSyncHandle(storage, "waffle-disks/late-stage-ws/meta")
  const Kernel = kernelWorkerClass()
  const held = Promise.withResolvers<() => void>()
  const owner = new AbortController()
  const stages: RuntimeStartupStage[] = []
  const runtime = createRuntime({
    filesystem: { storage: "opfs", name: "late-stage-ws" },
    workspaceOwnership: { onBusy: "error", signal: owner.signal },
    onStartupStage: (stage) => stages.push(stage),
    workers: {
      fs: () => {
        const kernel = new Kernel()
        const deliver = kernel.deliver.bind(kernel)
        // Keep the kernel's storage-handoff report on the port until the test lets it through.
        kernel.deliver = (message: KernelWorkerNotification) => {
          if (message.type !== STARTUP_STAGE_EVENT) return deliver(message)
          if (message.stage !== RuntimeStartupStage.StorageHandoff) return deliver(message)
          held.resolve(() => deliver(message))
        }
        return kernel as unknown as Worker
      },
      opfsIo: () => new TestOpfsWorker().asWorker(),
    },
  })
  cleanup.push(() => runtime.dispose())
  const deliverLate = await held.promise
  owner.abort(new Error("the page left"))
  await rejection(runtime.filesystem.ready())
  deliverLate()
  await runtime.dispose()
  expect(stages).toEqual([
    RuntimeStartupStage.Opening,
    RuntimeStartupStage.LockAcquired,
    RuntimeStartupStage.Failed,
  ])
})
