import { afterEach, expect, setDefaultTimeout, test } from "bun:test"
import { SharedFilesystem } from "../browser/shared-fs.js"
import type { SharedFilesystemState } from "../browser/shared-fs-state.js"
import type { WatchBatch } from "../core/filesystem.js"
import { WatchBatchKind } from "../core/watch-batch-kind.js"
import { createRuntime } from "../index.js"
import { VfsEngine } from "../vfs/engine.js"
import { Errno, isVfsErrnoError, VfsErrnoError } from "../vfs/errno.js"
import { PageLifecycle, PageSignal } from "../vfs/ownership/page-lifecycle.js"
import type { FilesystemWatchHandle } from "../vfs/runtime-bridge.js"
import { TmpfsDriver } from "../vfs/tmpfs.js"
import { DEFAULT_GUEST_GID, DEFAULT_GUEST_UID, DriverKind } from "../vfs/types.js"
import { HOST_WATCH_BURST_WINDOW_MS, type HostWatchClock } from "../vfs/worker/host/host-watches.js"
import { catalogMountHarness } from "./fixtures/catalog-mount-harness.js"
import { DrivenPage } from "./fixtures/driven-page.js"
import { TestOpfsWorker } from "./fixtures/opfs-worker.js"
import { kernelWorkerClass } from "./fixtures/runtime-kernel-worker.js"
import { SUBPROCESS_TEST_MS } from "./subprocess-caps.js"

setDefaultTimeout(SUBPROCESS_TEST_MS)

interface HeldWatchTimer {
  readonly id: number
  readonly fireAt: number
  readonly fire: () => void
  cancelled: boolean
  fired: boolean
}

class ControlledPageWatchClock implements HostWatchClock {
  private currentMs = 0
  private nextId = 1
  private readonly timers: HeldWatchTimer[] = []

  now(): number {
    return this.currentMs
  }

  setNow(targetMs: number): void {
    this.currentMs = targetMs
  }

  after(delayMs: number, fire: () => void): () => void {
    const entry: HeldWatchTimer = {
      id: this.nextId++,
      fireAt: this.currentMs + delayMs,
      fire,
      cancelled: false,
      fired: false,
    }
    this.timers.push(entry)
    return () => {
      if (entry.cancelled || entry.fired) return
      entry.cancelled = true
    }
  }

  microtask(fire: () => void): void {
    queueMicrotask(fire)
  }

  get pendingTimerCount(): number {
    let count = 0
    for (const timer of this.timers) {
      if (!timer.cancelled && !timer.fired) count++
    }
    return count
  }

  advanceBy(deltaMs: number): void {
    const targetMs = this.currentMs + deltaMs
    while (true) {
      let chosen: HeldWatchTimer | undefined
      for (const timer of this.timers) {
        if (timer.cancelled || timer.fired || timer.fireAt > targetMs) continue
        if (!chosen || timer.fireAt < chosen.fireAt || timer.id < chosen.id) chosen = timer
      }
      if (!chosen) break
      this.currentMs = chosen.fireAt
      chosen.fired = true
      chosen.fire()
    }
    this.currentMs = targetMs
  }
}

interface RecordedWatch {
  readonly handle: FilesystemWatchHandle
  readonly batches: WatchBatch[]
  closeCount(): number
  eventNames(): Array<string | null>
  waitForBatches(count: number): Promise<void>
}

function recordWatch(
  open: (options: {
    readonly recursive?: boolean
    readonly onBatch: (batch: WatchBatch) => void
    readonly onClose: () => void
  }) => FilesystemWatchHandle,
  recursive = true,
): RecordedWatch {
  const batches: WatchBatch[] = []
  let closes = 0
  const waiters = new Set<() => void>()
  const wake = () => {
    for (const fn of waiters) fn()
  }
  const handle = open({
    recursive,
    onBatch: (batch) => {
      batches.push(batch)
      wake()
    },
    onClose: () => {
      closes++
      wake()
    },
  })
  return {
    handle,
    batches,
    closeCount: () => closes,
    eventNames: () => batches.flatMap((batch) => batch.events.map((event) => event.name)),
    async waitForBatches(count: number): Promise<void> {
      if (batches.length >= count) return
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(
          () => reject(new Error(`Timed out waiting for ${count} batches (got ${batches.length})`)),
          5_000,
        )
        const check = () => {
          if (batches.length < count) return
          clearTimeout(timer)
          waiters.delete(check)
          resolve()
        }
        waiters.add(check)
        check()
      })
    },
  }
}

async function settleTurns(count = 8): Promise<void> {
  for (let i = 0; i < count; i++) {
    await new Promise<void>((resolve) => queueMicrotask(resolve))
  }
}

const { cleanup, withBrowserStorage } = catalogMountHarness(afterEach)

function createControlledRuntime() {
  const clock = new ControlledPageWatchClock()
  const openedWatchRoots: Array<Awaited<ReturnType<VfsEngine["openRoot"]>>> = []
  class TrackingEngine extends VfsEngine {
    override async openRoot(...args: Parameters<VfsEngine["openRoot"]>) {
      const opened = await super.openRoot(...args)
      openedWatchRoots.push(opened)
      return opened
    }
  }
  let engine!: VfsEngine
  const Kernel = kernelWorkerClass({
    host: {
      hostWatchClock: clock,
      createEngine: (tmpfsBudget) => {
        engine = new TrackingEngine({ tmpfsBudget })
        return engine
      },
    },
  })
  const runtime = createRuntime({ workers: { fs: () => new Kernel() as unknown as Worker } })
  cleanup.push(() => runtime.dispose())
  return { clock, runtime, getEngine: () => engine, openedWatchRoots }
}

function createControlledSharedFs() {
  const clock = new ControlledPageWatchClock()
  const Kernel = kernelWorkerClass({ host: { hostWatchClock: clock } })
  const fs = new SharedFilesystem({
    storage: "memory",
    worker: () => new Kernel() as unknown as Worker,
  })
  cleanup.push(() => fs.dispose())
  return { clock, fs }
}

async function primeLeadingAndBufferSecond(
  clock: ControlledPageWatchClock,
  write: (path: string, data: Uint8Array) => Promise<unknown>,
  watch: RecordedWatch,
): Promise<void> {
  await write("/lead", new Uint8Array([1]))
  await watch.waitForBatches(1)
  expect(watch.eventNames()).toContain("lead")
  expect(clock.pendingTimerCount).toBe(0)

  clock.setNow(2)
  await write("/buffered", new Uint8Array([2]))
  await settleTurns()
  expect(clock.pendingTimerCount).toBe(1)
  expect(watch.eventNames()).not.toContain("buffered")
}

test("runtime.filesystem.sync() flushes buffered host watch events synchronously before replying", async () => {
  const { clock, runtime } = createControlledRuntime()
  await runtime.filesystem.ready()
  const watch = recordWatch((opts) => runtime.filesystem.watch("/", opts))
  cleanup.push(() => watch.handle.close())
  await runtime.filesystem.drain()

  await primeLeadingAndBufferSecond(
    clock,
    (path, data) => runtime.filesystem.writeFile(path, data),
    watch,
  )

  await runtime.filesystem.sync()
  expect(clock.pendingTimerCount).toBe(0)
  expect(watch.eventNames()).toContain("buffered")
  expect(watch.closeCount()).toBe(0)
})

test("rejected runtime.filesystem.sync() flushes buffered host watch events before rejection settles", async () => {
  const { clock, runtime, getEngine } = createControlledRuntime()
  await runtime.filesystem.ready()
  class FailingSyncTmpfs extends TmpfsDriver {
    override async sync(): Promise<never> {
      throw new VfsErrnoError(Errno.ENOSPC, "No space left on device")
    }
  }
  await getEngine().mount({
    at: "/fail",
    driver: new FailingSyncTmpfs({
      volumeId: "tmpfs:fail-sync-all",
      uid: DEFAULT_GUEST_UID,
      gid: DEFAULT_GUEST_GID,
    }),
    type: DriverKind.TMPFS,
    createMountPoint: true,
  })
  const watch = recordWatch((opts) => runtime.filesystem.watch("/", opts))
  cleanup.push(() => watch.handle.close())
  await runtime.filesystem.drain()

  await primeLeadingAndBufferSecond(
    clock,
    (path, data) => runtime.filesystem.writeFile(path, data),
    watch,
  )

  let caught: unknown
  try {
    await runtime.filesystem.sync()
  } catch (err) {
    caught = err
    expect(clock.pendingTimerCount).toBe(0)
    expect(watch.eventNames()).toContain("buffered")
  }
  expect(isVfsErrnoError(caught)).toBe(true)
  if (isVfsErrnoError(caught)) expect(caught.errno).toBe(Errno.ENOSPC)
  await runtime.dispose()
  expect(watch.eventNames()).toContain("buffered")
})

test("root.sync() (OBJECT_CALL sync) flushes buffered host watch events synchronously before replying", async () => {
  const { clock, runtime } = createControlledRuntime()
  await runtime.filesystem.ready()
  const root = await runtime.filesystem.root("/")
  cleanup.push(() => root.close())
  const watch = recordWatch((opts) => runtime.filesystem.watch("/", opts))
  cleanup.push(() => watch.handle.close())
  await runtime.filesystem.drain()

  await primeLeadingAndBufferSecond(
    clock,
    (path, data) => runtime.filesystem.writeFile(path, data),
    watch,
  )

  await root.sync()
  expect(clock.pendingTimerCount).toBe(0)
  expect(watch.eventNames()).toContain("buffered")
  expect(watch.closeCount()).toBe(0)
})

test("rejected root.sync() flushes buffered host watch events before rejection settles", async () => {
  const { clock, runtime, getEngine } = createControlledRuntime()
  await runtime.filesystem.ready()
  class FailingSyncTmpfs extends TmpfsDriver {
    override async sync(): Promise<never> {
      throw new VfsErrnoError(Errno.ENOSPC, "No space left on device")
    }
  }
  await getEngine().mount({
    at: "/fail-root",
    driver: new FailingSyncTmpfs({
      volumeId: "tmpfs:fail-root-sync",
      uid: DEFAULT_GUEST_UID,
      gid: DEFAULT_GUEST_GID,
    }),
    type: DriverKind.TMPFS,
    createMountPoint: true,
  })
  const root = await runtime.filesystem.root("/fail-root")
  cleanup.push(() => root.close())
  const watch = recordWatch((opts) => runtime.filesystem.watch("/fail-root", opts))
  cleanup.push(() => watch.handle.close())
  await runtime.filesystem.drain()

  await primeLeadingAndBufferSecond(
    clock,
    (path, data) => runtime.filesystem.writeFile(`/fail-root${path}`, data),
    watch,
  )

  let caught: unknown
  try {
    await root.sync()
  } catch (err) {
    caught = err
    expect(clock.pendingTimerCount).toBe(0)
    expect(watch.eventNames()).toContain("buffered")
  }
  expect(isVfsErrnoError(caught)).toBe(true)
  if (isVfsErrnoError(caught)) expect(caught.errno).toBe(Errno.ENOSPC)
  await runtime.dispose()
  expect(watch.eventNames()).toContain("buffered")
})

test("SharedFilesystem.drain() flushes buffered host watch events synchronously before replying", async () => {
  const { clock, fs } = createControlledSharedFs()
  await fs.ready()
  const watch = recordWatch((opts) => fs.watch("/", opts))
  cleanup.push(() => watch.handle.close())
  await fs.drain()

  await primeLeadingAndBufferSecond(clock, (path, data) => fs.writeFile(path, data), watch)

  await fs.drain()
  expect(clock.pendingTimerCount).toBe(0)
  expect(watch.eventNames()).toContain("buffered")
  expect(watch.closeCount()).toBe(0)
})

test("parkStorage() flushes buffered host watch events synchronously before park settles", async () => {
  withBrowserStorage()
  const clock = new ControlledPageWatchClock()
  const Kernel = kernelWorkerClass({ host: { hostWatchClock: clock } })
  const page = new DrivenPage()
  const fs = new SharedFilesystem(
    {
      worker: () => new Kernel() as unknown as Worker,
      opfsIo: () => new TestOpfsWorker().asWorker(),
      storage: "opfs",
      name: "park-watch-flush",
      workspaceOwnership: { onBusy: "error", park: "hidden" },
    },
    undefined,
    undefined,
    false,
    new PageLifecycle(page),
  )
  cleanup.push(() => fs.dispose())
  await fs.ready()

  const watch = recordWatch((opts) => fs.watch("/", opts))
  cleanup.push(() => watch.handle.close())
  await fs.drain()

  await primeLeadingAndBufferSecond(clock, (path, data) => fs.writeFile(path, data), watch)

  const parked = new Promise<SharedFilesystemState>((resolve) => {
    const prev = fs.onStateChange
    fs.onStateChange = (state) => {
      void prev?.(state)
      if (state.parked) resolve(state)
    }
    if (fs.state.parked) resolve(fs.state)
  })
  page.emit(PageSignal.Hidden)
  await parked

  expect(clock.pendingTimerCount).toBe(0)
  expect(watch.eventNames()).toContain("buffered")
  expect(watch.closeCount()).toBe(0)
})

test("runtime.dispose() cancels held watch timers immediately with one onClose and zero late callbacks", async () => {
  const { clock, runtime } = createControlledRuntime()
  await runtime.filesystem.ready()
  const watch = recordWatch((opts) => runtime.filesystem.watch("/", opts))
  await runtime.filesystem.drain()

  await primeLeadingAndBufferSecond(
    clock,
    (path, data) => runtime.filesystem.writeFile(path, data),
    watch,
  )
  const countBeforeDispose = watch.batches.length

  await runtime.dispose()
  expect(clock.pendingTimerCount).toBe(0)
  clock.advanceBy(HOST_WATCH_BURST_WINDOW_MS * 4)
  await settleTurns()

  expect(clock.pendingTimerCount).toBe(0)
  expect(watch.closeCount()).toBe(1)
  expect(watch.batches).toHaveLength(countBeforeDispose)
})

test("SharedFilesystem.dispose() cancels held watch timers immediately with one onClose and zero late callbacks", async () => {
  const { clock, fs } = createControlledSharedFs()
  await fs.ready()
  const watch = recordWatch((opts) => fs.watch("/", opts))
  await fs.drain()

  await primeLeadingAndBufferSecond(clock, (path, data) => fs.writeFile(path, data), watch)
  const countBeforeDispose = watch.batches.length

  await fs.dispose()
  expect(clock.pendingTimerCount).toBe(0)
  clock.advanceBy(HOST_WATCH_BURST_WINDOW_MS * 4)
  await settleTurns()

  expect(clock.pendingTimerCount).toBe(0)
  expect(watch.closeCount()).toBe(1)
  expect(watch.batches).toHaveLength(countBeforeDispose)
})

test("SharedFilesystem.beginRuntimeDispose() cancels held watch timers immediately with one onClose and zero late callbacks", async () => {
  const { clock, fs } = createControlledSharedFs()
  await fs.ready()
  const watch = recordWatch((opts) => fs.watch("/", opts))
  await fs.drain()

  await primeLeadingAndBufferSecond(clock, (path, data) => fs.writeFile(path, data), watch)
  const countBeforeDispose = watch.batches.length

  fs.beginRuntimeDispose()
  await settleTurns()
  expect(clock.pendingTimerCount).toBe(0)
  clock.advanceBy(HOST_WATCH_BURST_WINDOW_MS * 4)
  await settleTurns()

  expect(clock.pendingTimerCount).toBe(0)
  expect(watch.closeCount()).toBe(1)
  expect(watch.batches).toHaveLength(countBeforeDispose)
})

test("explicit watch.close() cancels held watch timer immediately with one onClose and zero late callbacks", async () => {
  const { clock, runtime } = createControlledRuntime()
  await runtime.filesystem.ready()
  const watch = recordWatch((opts) => runtime.filesystem.watch("/", opts))
  await runtime.filesystem.drain()

  await primeLeadingAndBufferSecond(
    clock,
    (path, data) => runtime.filesystem.writeFile(path, data),
    watch,
  )
  const countBeforeClose = watch.batches.length

  watch.handle.close()
  await watch.handle.closed
  await runtime.filesystem.drain()
  expect(clock.pendingTimerCount).toBe(0)
  clock.advanceBy(HOST_WATCH_BURST_WINDOW_MS * 4)
  await settleTurns()

  expect(clock.pendingTimerCount).toBe(0)
  expect(watch.closeCount()).toBe(1)
  expect(watch.batches).toHaveLength(countBeforeClose)
})

test("normal root close flushes buffered events before closed and detached unmount emits overflow then closed", async () => {
  const { clock, runtime, getEngine, openedWatchRoots } = createControlledRuntime()
  await runtime.filesystem.ready()
  const subMount = await getEngine().mount({
    at: "/sub",
    driver: new TmpfsDriver({
      volumeId: "tmpfs:sub-page",
      uid: DEFAULT_GUEST_UID,
      gid: DEFAULT_GUEST_GID,
    }),
    type: DriverKind.TMPFS,
    createMountPoint: true,
  })
  const watch = recordWatch((opts) => runtime.filesystem.watch("/sub", opts))
  cleanup.push(() => watch.handle.close())
  await runtime.filesystem.drain()
  const watchRoot = openedWatchRoots.at(-1)!

  await runtime.filesystem.writeFile("/sub/first", new Uint8Array([1]))
  await watch.waitForBatches(1)
  expect(watch.eventNames()).toContain("first")

  clock.setNow(2)
  await runtime.filesystem.writeFile("/sub/final", new Uint8Array([2]))
  await settleTurns()
  expect(clock.pendingTimerCount).toBe(1)
  expect(watch.eventNames()).not.toContain("final")

  await watchRoot.close()
  await watch.handle.closed
  await settleTurns()

  expect(clock.pendingTimerCount).toBe(0)
  expect(watch.closeCount()).toBe(1)
  expect(watch.batches).toHaveLength(3)
  expect(watch.batches[1]?.kind).toBe(WatchBatchKind.events)
  expect(watch.batches[1]?.events.map((event) => event.name)).toEqual(["final"])
  expect(watch.batches[2]?.kind).toBe(WatchBatchKind.closed)

  // Detached unmount cancels held timer, emits overflow then closed, and fires onClose once.
  const unmountWatch = recordWatch((opts) => runtime.filesystem.watch("/sub", opts))
  cleanup.push(() => unmountWatch.handle.close())
  await runtime.filesystem.drain()
  clock.setNow(20)
  await runtime.filesystem.writeFile("/sub/u1", new Uint8Array([1]))
  await unmountWatch.waitForBatches(1)
  clock.setNow(22)
  await runtime.filesystem.writeFile("/sub/u2", new Uint8Array([2]))
  await settleTurns()
  expect(clock.pendingTimerCount).toBe(1)

  await getEngine().unmount(subMount.id, { detach: true })
  await unmountWatch.handle.closed
  await settleTurns()

  expect(clock.pendingTimerCount).toBe(0)
  expect(unmountWatch.closeCount()).toBe(1)
  expect(unmountWatch.batches[1]?.kind).toBe(WatchBatchKind.overflow)
  expect(unmountWatch.batches[2]?.kind).toBe(WatchBatchKind.closed)
})

test("512-link short-name fan-out flushes prior buffered events and delivers intact; long-name control overflows", async () => {
  const { clock, runtime } = createControlledRuntime()
  await runtime.filesystem.ready()
  const root = await runtime.filesystem.root("/")
  cleanup.push(() => root.close())

  // Short-name 512-link fan-out: <= 63 B names stay inside VfsWatchManager's 64 KiB projection cap.
  await runtime.filesystem.mkdirp("/short")
  const shortOrigin = await root.open("short/l0", { access: "readwrite", create: true })
  await shortOrigin.write(new Uint8Array([1]))
  for (let i = 1; i < 512; i++) await root.link("short/l0", `short/l${i}`)
  await shortOrigin.close()

  const shortWatch = recordWatch((opts) => runtime.filesystem.watch("/short", opts), false)
  cleanup.push(() => shortWatch.handle.close())
  await runtime.filesystem.drain()

  await runtime.filesystem.writeFile("/short/lead", new Uint8Array([1]))
  await shortWatch.waitForBatches(1)
  clock.setNow(2)
  await runtime.filesystem.writeFile("/short/pre", new Uint8Array([2]))
  await settleTurns()
  expect(clock.pendingTimerCount).toBe(1)

  const writer = await root.open("short/l0", { access: "write" })
  await writer.write(new Uint8Array([9]))
  await writer.close()
  await shortWatch.waitForBatches(3)

  expect(clock.pendingTimerCount).toBe(0)
  expect(shortWatch.batches.some((batch) => batch.kind === WatchBatchKind.overflow)).toBe(false)
  expect(shortWatch.batches[1]?.events.map((event) => event.name)).toEqual(["pre"])
  const fanoutBatch = shortWatch.batches[2]
  expect(fanoutBatch?.kind).toBe(WatchBatchKind.events)
  expect(fanoutBatch?.events).toHaveLength(512)
  const expectedNames = Array.from({ length: 512 }, (_, i) => `l${i}`).toSorted()
  expect(fanoutBatch?.events.map((event) => event.name).toSorted()).toEqual(expectedNames)

  // Long-name control: 80-byte names exceed VfsWatchManager's 64 KiB projection byte limit.
  await runtime.filesystem.mkdirp("/long")
  const prefix = "x".repeat(75)
  const longOrigin = await root.open(`long/${prefix}0000`, { access: "readwrite", create: true })
  await longOrigin.write(new Uint8Array([1]))
  for (let i = 1; i < 512; i++) {
    await root.link(`long/${prefix}0000`, `long/${prefix}${String(i).padStart(4, "0")}`)
  }
  await longOrigin.close()

  const longWatch = recordWatch((opts) => runtime.filesystem.watch("/long", opts), false)
  cleanup.push(() => longWatch.handle.close())
  await runtime.filesystem.drain()

  clock.setNow(20)
  await runtime.filesystem.writeFile("/long/lead", new Uint8Array([1]))
  await longWatch.waitForBatches(1)
  clock.setNow(22)
  await runtime.filesystem.writeFile("/long/discarded", new Uint8Array([2]))
  await settleTurns()
  expect(clock.pendingTimerCount).toBe(1)

  const longWriter = await root.open(`long/${prefix}0000`, { access: "write" })
  await longWriter.write(new Uint8Array([7]))
  await longWriter.close()
  await longWatch.waitForBatches(2)

  expect(clock.pendingTimerCount).toBe(0)
  expect(longWatch.batches[1]?.kind).toBe(WatchBatchKind.overflow)
  expect(longWatch.eventNames()).not.toContain("discarded")
})

test("burst of 1,024 rapid writes cuts onBatch deliveries by >= 95% with exact order and zero overflow", async () => {
  const { clock, runtime } = createControlledRuntime()
  await runtime.filesystem.ready()
  await runtime.filesystem.mkdirp("/burst")
  const watch = recordWatch((opts) => runtime.filesystem.watch("/burst", opts))
  cleanup.push(() => watch.handle.close())
  await runtime.filesystem.drain()

  const totalWrites = 1_024
  const expectedNames: string[] = []
  const payload = new Uint8Array([42])
  for (let i = 0; i < totalWrites; i++) {
    const fileName = `f${String(i).padStart(4, "0")}`
    expectedNames.push(fileName)
    await runtime.filesystem.writeFile(`/burst/${fileName}`, payload)
    if (i === 0) {
      await watch.waitForBatches(1)
      clock.setNow(1)
    }
  }
  await runtime.filesystem.sync()

  expect(clock.pendingTimerCount).toBe(0)
  expect(watch.batches.some((batch) => batch.kind === WatchBatchKind.overflow)).toBe(false)
  expect(watch.batches.length).toBeLessThanOrEqual(Math.floor(totalWrites * 0.05))

  const observedEvents = watch.batches.flatMap((batch) => batch.events)
  expect(observedEvents.map((event) => event.name)).toEqual(expectedNames)
  for (let i = 0; i < observedEvents.length; i++) {
    expect(observedEvents[i]?.id).toBe(BigInt(i + 1))
  }
})
