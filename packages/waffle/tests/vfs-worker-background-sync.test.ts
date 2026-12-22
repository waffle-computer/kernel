import { afterEach, expect, setDefaultTimeout, spyOn, test } from "bun:test"
import { SharedFilesystem } from "../browser/shared-fs.js"
import type { SharedFilesystemState } from "../browser/shared-fs-state.js"
import type { ExtentDisk, ExtentWriteBatchItem } from "../vfs/diskfs/disk.js"
import { DiskfsDriver, FaultingMemoryDisk } from "../vfs/diskfs/index.js"
import { isDiskfsOpfsExtentName, OpfsIoKind } from "../vfs/diskfs/opfs-layout.js"
import type { OpfsIoWorkerEngine } from "../vfs/diskfs/opfs-io-worker.js"
import { SyncCaller } from "../vfs/engine-helpers.js"
import { VfsEngine } from "../vfs/engine.js"
import { Errno } from "../vfs/errno.js"
import { PageLifecycle, PageSignal } from "../vfs/ownership/page-lifecycle.js"
import { TmpfsDriver } from "../vfs/tmpfs.js"
import {
  BLOCK_SIZE,
  DriverKind,
  StorageBackend,
  type CommitReceipt,
  type SyncResult,
  type WatchBatch,
} from "../vfs/types.js"
import { VfsWatchManager } from "../vfs/watch.js"
import {
  BG_SYNC_DEBOUNCE_MS,
  BG_SYNC_MAX_WAIT_MS,
  BackgroundSyncScheduler,
  FIRST_COMMIT_RETRY_MS,
  MAX_COMMIT_RETRY_MS,
  type BackgroundSyncClock,
  type BackgroundSyncDriver,
} from "../vfs/worker/host/background-sync.js"
import { VfsKernelWorkerHost } from "../vfs/worker/kernel-worker.js"
import { KernelRequestType, type KernelWorkerRequest } from "../vfs/worker/protocol.js"
import { createBrowserWorkspacesApi } from "../workspaces.js"
import { catalogMountHarness, diskMount } from "./fixtures/catalog-mount-harness.js"
import { DrivenPage } from "./fixtures/driven-page.js"
import { TestOpfsWorker } from "./fixtures/opfs-worker.js"
import { kernelWorkerClass } from "./fixtures/runtime-kernel-worker.js"
import { SiteDisk, noRoom } from "./fixtures/site-disk.ts"
import { SUBPROCESS_TEST_MS } from "./subprocess-caps.ts"

setDefaultTimeout(SUBPROCESS_TEST_MS)

const WRITE_INTERVAL_MS = 2
const TIMER_FLOOR_MS = 4
const CHUNK_BYTES = 16
const IDLE_SETTLE_MS = 60_000

const enc = new TextEncoder()
const dec = new TextDecoder()

interface ScheduledTimer {
  readonly id: number
  readonly fireAt: number
  readonly requestedDelayMs: number
  readonly fire: () => void
  cancelled: boolean
  fired: boolean
}

/** Deterministic monotonic clock and one-shot timer queue with optional timer floor. */
class ControlledSyncClock implements BackgroundSyncClock {
  private nowMs = 0
  private nextId = 1
  private readonly timers: ScheduledTimer[] = []
  readonly scheduledDelays: number[] = []
  cancelledCount = 0
  firedCount = 0

  constructor(private readonly minDelayMs = 0) {}

  now(): number {
    return this.nowMs
  }

  after(delayMs: number, fire: () => void): () => void {
    this.scheduledDelays.push(delayMs)
    const effective = Math.max(delayMs, this.minDelayMs)
    const entry: ScheduledTimer = {
      id: this.nextId++,
      fireAt: this.nowMs + effective,
      requestedDelayMs: delayMs,
      fire,
      cancelled: false,
      fired: false,
    }
    this.timers.push(entry)
    return () => {
      if (entry.cancelled || entry.fired) return
      entry.cancelled = true
      this.cancelledCount++
    }
  }

  get pendingCount(): number {
    let count = 0
    for (const timer of this.timers) {
      if (!timer.cancelled && !timer.fired) count++
    }
    return count
  }

  setNow(targetMs: number): void {
    if (targetMs < this.nowMs) throw new Error("ControlledSyncClock is monotonic")
    this.nowMs = targetMs
  }

  async fireDue(): Promise<void> {
    while (true) {
      const next = this.earliestDue(this.nowMs)
      if (!next) break
      next.fired = true
      this.firedCount++
      next.fire()
      await settleAsyncWork()
    }
  }

  async advanceTo(targetMs: number): Promise<void> {
    if (targetMs < this.nowMs) throw new Error("ControlledSyncClock is monotonic")
    while (true) {
      const next = this.earliestDue(targetMs)
      if (!next) break
      this.nowMs = next.fireAt
      next.fired = true
      this.firedCount++
      next.fire()
      await settleAsyncWork()
    }
    this.nowMs = targetMs
  }

  advanceBy(deltaMs: number): Promise<void> {
    return this.advanceTo(this.nowMs + deltaMs)
  }

  private earliestDue(limitMs: number): ScheduledTimer | undefined {
    let chosen: ScheduledTimer | undefined
    for (const timer of this.timers) {
      if (timer.cancelled || timer.fired || timer.fireAt > limitMs) continue
      if (!chosen || isEarlierTimer(timer, chosen)) chosen = timer
    }
    return chosen
  }
}

function isEarlierTimer(candidate: ScheduledTimer, current: ScheduledTimer): boolean {
  if (candidate.fireAt !== current.fireAt) return candidate.fireAt < current.fireAt
  return candidate.id < current.id
}

function nextMessageTurn(): Promise<void> {
  return new Promise((resolve) => {
    const channel = new MessageChannel()
    channel.port1.onmessage = () => {
      channel.port1.close()
      channel.port2.close()
      resolve()
    }
    channel.port2.postMessage(undefined)
  })
}

async function settleAsyncWork(): Promise<void> {
  await nextMessageTurn()
  await nextMessageTurn()
}

class ObservingEngine extends VfsEngine {
  readonly kernelSyncTimes: number[] = []
  readonly pageSyncTimes: number[] = []
  readonly driverSyncTimes = new Map<string, number[]>()

  constructor(
    private readonly clock: ControlledSyncClock,
    options?: ConstructorParameters<typeof VfsEngine>[0],
  ) {
    super(options)
  }

  override syncAll(caller: SyncCaller) {
    if (caller === SyncCaller.KERNEL) this.kernelSyncTimes.push(this.clock.now())
    if (caller === SyncCaller.PAGE) this.pageSyncTimes.push(this.clock.now())
    return super.syncAll(caller)
  }

  override syncDriver(driver: Parameters<VfsEngine["syncDriver"]>[0], caller: SyncCaller) {
    if (caller === SyncCaller.KERNEL) {
      const now = this.clock.now()
      this.kernelSyncTimes.push(now)
      const list = this.driverSyncTimes.get(driver.volumeId) ?? []
      list.push(now)
      this.driverSyncTimes.set(driver.volumeId, list)
    }
    return super.syncDriver(driver, caller)
  }

  override syncDriverEpoch(
    driver: Parameters<VfsEngine["syncDriverEpoch"]>[0],
    targetEpoch: Parameters<VfsEngine["syncDriverEpoch"]>[1],
  ) {
    return super.syncDriverEpoch(driver, targetEpoch)
  }
}

/** Memory disk that can refuse batches (`ENOSPC`), hold publication, or simulate park/fault state. */
class ControllableDisk extends FaultingMemoryDisk {
  full = false
  holding = false
  faulted = false
  loss: Error | undefined
  refusals = 0
  publishes = 0
  beforeFullRefusal: (() => Promise<void>) | undefined
  beforePublish: (() => Promise<void>) | undefined

  override async writeBatch(items: readonly ExtentWriteBatchItem[]): Promise<void> {
    if (!this.full) return super.writeBatch(items)
    const hook = this.beforeFullRefusal
    if (hook) {
      this.beforeFullRefusal = undefined
      await hook()
    }
    this.refusals++
    await super.writeBatch(items.slice(0, items.length >> 1))
    throw noRoom()
  }

  override async publishRoot(...args: Parameters<FaultingMemoryDisk["publishRoot"]>) {
    await this.beforePublish?.()
    await super.publishRoot(...args)
    this.publishes++
  }
}

type KernelRequestBody = KernelWorkerRequest extends infer Request
  ? Request extends KernelWorkerRequest
    ? Omit<Request, "id">
    : never
  : never

interface MountedHarness {
  readonly clock: ControlledSyncClock
  readonly engine: ObservingEngine
  readonly host: VfsKernelWorkerHost
  request(req: KernelRequestBody): Promise<unknown>
}

const activeHosts: VfsKernelWorkerHost[] = []
const { cleanup: parkCleanup, withBrowserStorage } = catalogMountHarness(afterEach)

afterEach(async () => {
  for (const host of activeHosts.splice(0).toReversed()) {
    await host.dispose().catch(() => {})
  }
})

async function createWorkerHarness(options: {
  readonly minDelayMs?: number
  readonly disks: ReadonlyMap<string, ExtentDisk> | ((workspace: string) => ExtentDisk | undefined)
  readonly mounts: readonly {
    readonly at: string
    readonly workspace?: string
    readonly type?: typeof DriverKind.DISKFS | typeof DriverKind.TMPFS
  }[]
}): Promise<MountedHarness> {
  const clock = new ControlledSyncClock(options.minDelayMs ?? 0)
  let engine!: ObservingEngine
  const { disks } = options
  const resolveDisk =
    typeof disks === "function" ? disks : (workspace: string) => disks.get(workspace)
  const host = new VfsKernelWorkerHost(undefined, {
    backgroundSyncClock: clock,
    createEngine: (tmpfsBudget) => {
      engine = new ObservingEngine(clock, { tmpfsBudget })
      return engine
    },
    lockDisk: async () => ({
      target: { backend: StorageBackend.MEMORY, create: true },
      unlockDisk: undefined,
    }),
    openDisk: async (workspace) => {
      const disk = resolveDisk(workspace)
      if (!disk) throw new Error(`Missing disk for workspace ${workspace}`)
      return {
        disk,
        close: async () => {
          await disk.close()
        },
      }
    },
  })
  activeHosts.push(host)

  let nextId = 1
  const request = async (body: KernelRequestBody): Promise<unknown> => {
    const req = { ...body, id: nextId++ } as KernelWorkerRequest
    const { response } = await host.handleRequest(req)
    if (!response.ok) throw Object.assign(new Error(response.message), { errno: response.errno })
    return response.result
  }

  await request({
    type: KernelRequestType.INIT,
    config: {
      mounts: options.mounts.map((entry) =>
        entry.type === DriverKind.TMPFS
          ? { at: entry.at, type: DriverKind.TMPFS, createMountPoint: entry.at !== "/" }
          : {
              at: entry.at,
              type: DriverKind.DISKFS,
              workspace: entry.workspace!,
              createMountPoint: entry.at !== "/",
            },
      ),
    },
  })

  return { clock, engine, host, request }
}

async function readRecovered(disk: ExtentDisk, name: string): Promise<Uint8Array | undefined> {
  const driver = await DiskfsDriver.open(disk, { formatIfEmpty: false })
  const engine = new VfsEngine()
  await engine.mount({ at: "/", driver })
  const root = await engine.openRoot("/")
  try {
    return (await root.readFile(name)).bytes.slice()
  } catch {
    return undefined
  } finally {
    await root.close()
    await driver.release()
  }
}

function makePattern(step: number): Uint8Array {
  return new Uint8Array(CHUNK_BYTES).fill((step % 251) + 1)
}

function waitForFsState(
  fs: SharedFilesystem,
  predicate: (state: SharedFilesystemState) => boolean,
): Promise<SharedFilesystemState> {
  if (predicate(fs.state)) return Promise.resolve(fs.state)
  const done = Promise.withResolvers<SharedFilesystemState>()
  const previous = fs.onStateChange
  fs.onStateChange = (state) => {
    void previous?.(state)
    if (predicate(state)) done.resolve(state)
  }
  return done.promise
}

test("writes every 2 ms under a 4 ms timer floor complete two consecutive 5 s windows", async () => {
  const disk = new ControllableDisk()
  const { clock, engine } = await createWorkerHarness({
    minDelayMs: TIMER_FLOOR_MS,
    disks: new Map([["ws", disk]]),
    mounts: [{ at: "/", workspace: "ws" }],
  })

  const root = await engine.openRoot("/")
  // Keep writes inline (<= 256 B) so resident unfrozen blocks stay well below the 1,024-block
  // pressure trigger and this test isolates the 5 s bounded debounce window under a 4 ms floor.
  const file = await root.open("stream.bin", { access: "readwrite", create: true })
  const stepsPerWindow = BG_SYNC_MAX_WAIT_MS / WRITE_INTERVAL_MS
  const totalSteps = 2 * stepsPerWindow + 10
  let window1Bytes: Uint8Array | undefined
  let window1SyncTime: number | undefined

  for (let step = 0; step < totalSteps; step++) {
    const now = step * WRITE_INTERVAL_MS
    await clock.advanceTo(now)
    if (window1Bytes === undefined && engine.kernelSyncTimes.length === 1) {
      window1SyncTime = engine.kernelSyncTimes[0]
      window1Bytes = await readRecovered(disk.cloneAfterCrash(), "stream.bin")
    }
    await file.write(enc.encode(`step:${step}`), { offset: 0n })
  }

  await clock.advanceTo(totalSteps * WRITE_INTERVAL_MS + TIMER_FLOOR_MS)
  const window2Bytes = await readRecovered(disk.cloneAfterCrash(), "stream.bin")
  await file.close()
  await root.close()

  expect(engine.kernelSyncTimes.length).toBe(2)
  expect(clock.cancelledCount).toBe(0)
  expect(window1SyncTime).toBeGreaterThanOrEqual(BG_SYNC_MAX_WAIT_MS)
  expect(window1SyncTime).toBeLessThanOrEqual(BG_SYNC_MAX_WAIT_MS + TIMER_FLOOR_MS)
  expect(engine.kernelSyncTimes[1]).toBeGreaterThanOrEqual(2 * BG_SYNC_MAX_WAIT_MS)
  expect(engine.kernelSyncTimes[1]).toBeLessThanOrEqual(
    2 * BG_SYNC_MAX_WAIT_MS + 2 * TIMER_FLOOR_MS,
  )

  const window1LastStep = Math.floor(window1SyncTime! / WRITE_INTERVAL_MS) - 1
  expect(dec.decode(window1Bytes)).toBe(`step:${window1LastStep}`)

  const window2LastStep = Math.floor(engine.kernelSyncTimes[1]! / WRITE_INTERVAL_MS) - 1
  expect(dec.decode(window2Bytes)).toBe(`step:${window2LastStep}`)
})

test("exact deadline boundary and late writes at or after due time do not cancel the wake", async () => {
  const disk = new ControllableDisk()
  const { clock, engine, request } = await createWorkerHarness({
    minDelayMs: TIMER_FLOOR_MS,
    disks: new Map([["ws", disk]]),
    mounts: [{ at: "/", workspace: "ws" }],
  })

  // Drive writes up to just before the 5 s cap so the final armed wake targets t = 5,000 ms.
  for (
    let now = 0;
    now <= BG_SYNC_MAX_WAIT_MS - WRITE_INTERVAL_MS;
    now += BG_SYNC_DEBOUNCE_MS - 2
  ) {
    await clock.advanceTo(now)
    await request({
      type: KernelRequestType.WRITE_FILE,
      path: "/edge.txt",
      bytes: enc.encode(`t=${now}`),
    })
  }
  await clock.advanceTo(BG_SYNC_MAX_WAIT_MS - WRITE_INTERVAL_MS)
  expect(engine.kernelSyncTimes).toEqual([])
  expect(clock.pendingCount).toBe(1)

  // Move to exact deadline without firing yet, and land a late write before the callback runs.
  clock.setNow(BG_SYNC_MAX_WAIT_MS)
  await request({
    type: KernelRequestType.WRITE_FILE,
    path: "/edge.txt",
    bytes: enc.encode("at-deadline"),
  })
  expect(clock.cancelledCount).toBe(0)
  expect(clock.pendingCount).toBe(1)

  // Also land a write past the deadline (under a delayed callback / timer floor) before firing.
  clock.setNow(BG_SYNC_MAX_WAIT_MS + TIMER_FLOOR_MS)
  await request({
    type: KernelRequestType.WRITE_FILE,
    path: "/edge.txt",
    bytes: enc.encode("past-deadline"),
  })
  expect(clock.cancelledCount).toBe(0)
  expect(clock.pendingCount).toBe(1)

  await clock.fireDue()
  expect(engine.kernelSyncTimes).toEqual([BG_SYNC_MAX_WAIT_MS + TIMER_FLOOR_MS])
  expect(clock.pendingCount).toBe(0)
  const recovered = await readRecovered(disk.cloneAfterCrash(), "edge.txt")
  expect(dec.decode(recovered)).toBe("past-deadline")

  // Second check: exact now === target (0 timer floor), callback fires right at target.
  const exactDisk = new ControllableDisk()
  const exact = await createWorkerHarness({
    minDelayMs: 0,
    disks: new Map([["exact", exactDisk]]),
    mounts: [{ at: "/", workspace: "exact" }],
  })
  await exact.request({
    type: KernelRequestType.WRITE_FILE,
    path: "/exact.txt",
    bytes: enc.encode("first"),
  })
  for (let t = BG_SYNC_DEBOUNCE_MS - 1; t < BG_SYNC_MAX_WAIT_MS; t += BG_SYNC_DEBOUNCE_MS - 1) {
    await exact.clock.advanceTo(t)
    await exact.request({
      type: KernelRequestType.WRITE_FILE,
      path: "/exact.txt",
      bytes: enc.encode(`step-${t}`),
    })
  }
  await exact.clock.advanceTo(BG_SYNC_MAX_WAIT_MS - 1)
  expect(exact.engine.kernelSyncTimes).toEqual([])
  exact.clock.setNow(BG_SYNC_MAX_WAIT_MS)
  await exact.request({
    type: KernelRequestType.WRITE_FILE,
    path: "/exact.txt",
    bytes: enc.encode("exact-boundary"),
  })
  expect(exact.clock.cancelledCount).toBe(0)
  await exact.clock.fireDue()
  expect(exact.engine.kernelSyncTimes).toEqual([BG_SYNC_MAX_WAIT_MS])
  expect(dec.decode(await readRecovered(exactDisk.cloneAfterCrash(), "exact.txt"))).toBe(
    "exact-boundary",
  )
})

test("writes arriving during an in-flight syncAll start a fresh window", async () => {
  const disk = new ControllableDisk()
  const { clock, engine } = await createWorkerHarness({
    disks: new Map([["ws", disk]]),
    mounts: [{ at: "/", workspace: "ws" }],
  })
  const root = await engine.openRoot("/")
  const writeBuffered = async (name: string, content: string) => {
    const fd = await root.open(name, { access: "readwrite", create: true, truncate: true })
    await fd.write(enc.encode(content), { offset: 0n })
    await fd.close()
  }

  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  try {
    await writeBuffered("a.txt", "first")
    disk.beforePublish = () => {
      disk.beforePublish = undefined
      entered.resolve()
      return release.promise
    }

    await clock.advanceTo(BG_SYNC_DEBOUNCE_MS)
    await entered.promise
    expect(engine.kernelSyncTimes).toEqual([BG_SYNC_DEBOUNCE_MS])
    expect(clock.pendingCount).toBe(0)

    // Write arrives while the first syncAll is still blocked in publishRoot.
    const midSyncAt = BG_SYNC_DEBOUNCE_MS + 10
    await clock.advanceTo(midSyncAt)
    await writeBuffered("b.txt", "during-sync")
    expect(clock.pendingCount).toBe(1)

    release.resolve()
    await settleAsyncWork()
    expect(dec.decode(await readRecovered(disk.cloneAfterCrash(), "a.txt"))).toBe("first")
    expect(await readRecovered(disk.cloneAfterCrash(), "b.txt")).toBeUndefined()

    await clock.advanceTo(midSyncAt + BG_SYNC_DEBOUNCE_MS - 1)
    expect(engine.kernelSyncTimes).toEqual([BG_SYNC_DEBOUNCE_MS])

    await clock.advanceTo(midSyncAt + BG_SYNC_DEBOUNCE_MS)
    expect(engine.kernelSyncTimes).toEqual([BG_SYNC_DEBOUNCE_MS, midSyncAt + BG_SYNC_DEBOUNCE_MS])
    expect(dec.decode(await readRecovered(disk.cloneAfterCrash(), "b.txt"))).toBe("during-sync")
  } finally {
    release.resolve()
    await root.close()
  }
})

test("idle debounce saves 40 ms after the last write when below the 5 s cap", async () => {
  const disk = new ControllableDisk()
  const { clock, engine, request } = await createWorkerHarness({
    disks: new Map([["ws", disk]]),
    mounts: [{ at: "/", workspace: "ws" }],
  })

  await request({
    type: KernelRequestType.WRITE_FILE,
    path: "/idle.txt",
    bytes: enc.encode("v1"),
  })
  await clock.advanceTo(20)
  await request({
    type: KernelRequestType.WRITE_FILE,
    path: "/idle.txt",
    bytes: enc.encode("v2"),
  })
  await clock.advanceTo(35)
  await request({
    type: KernelRequestType.WRITE_FILE,
    path: "/idle.txt",
    bytes: enc.encode("v3"),
  })

  // Keeps the earlier wake at 40 ms and rearms for the remaining 35 ms (target = 75 ms).
  expect(clock.cancelledCount).toBe(0)
  await clock.advanceTo(BG_SYNC_DEBOUNCE_MS)
  expect(engine.kernelSyncTimes).toEqual([])
  expect(clock.scheduledDelays).toEqual([BG_SYNC_DEBOUNCE_MS, 35])

  await clock.advanceTo(35 + BG_SYNC_DEBOUNCE_MS - 1)
  expect(engine.kernelSyncTimes).toEqual([])

  await clock.advanceTo(35 + BG_SYNC_DEBOUNCE_MS)
  expect(engine.kernelSyncTimes).toEqual([35 + BG_SYNC_DEBOUNCE_MS])
  expect(dec.decode(await readRecovered(disk.cloneAfterCrash(), "idle.txt"))).toBe("v3")

  await clock.advanceBy(IDLE_SETTLE_MS)
  expect(engine.kernelSyncTimes).toEqual([35 + BG_SYNC_DEBOUNCE_MS])
  expect(clock.pendingCount).toBe(0)
})

test("failed-commit retry backs off exponentially when idle and stops once space returns", async () => {
  const disk = new ControllableDisk()
  const { clock, request } = await createWorkerHarness({
    disks: new Map([["ws", disk]]),
    mounts: [{ at: "/", workspace: "ws" }],
  })

  disk.full = true
  await request({
    type: KernelRequestType.WRITE_FILE,
    path: "/unsaved.txt",
    bytes: enc.encode("waiting"),
  })

  await clock.advanceTo(BG_SYNC_DEBOUNCE_MS)
  expect(disk.refusals).toBe(1)

  const expectedBackoff = [
    FIRST_COMMIT_RETRY_MS,
    2_000,
    4_000,
    8_000,
    16_000,
    MAX_COMMIT_RETRY_MS,
    MAX_COMMIT_RETRY_MS,
  ]
  for (let i = 0; i < expectedBackoff.length; i++) {
    const stepDelay = expectedBackoff[i]!
    const refusalsBefore = disk.refusals
    await clock.advanceBy(stepDelay - 1)
    expect(disk.refusals).toBe(refusalsBefore)
    await clock.advanceBy(1)
    expect(disk.refusals).toBe(refusalsBefore + 1)
  }
  expect(clock.scheduledDelays).toEqual(
    [BG_SYNC_DEBOUNCE_MS].concat(expectedBackoff, [MAX_COMMIT_RETRY_MS]),
  )

  disk.full = false
  await clock.advanceBy(MAX_COMMIT_RETRY_MS)
  expect(dec.decode(await readRecovered(disk.cloneAfterCrash(), "unsaved.txt"))).toBe("waiting")
  expect(clock.pendingCount).toBe(0)

  const firedAfterRecovery = clock.firedCount
  await clock.advanceBy(IDLE_SETTLE_MS)
  expect(clock.firedCount).toBe(firedAfterRecovery)
})

test("failed-commit quick retry fires 40 ms after a deletion that frees room", async () => {
  const disk = new SiteDisk(false)
  const { clock, engine, request } = await createWorkerHarness({
    disks: new Map([["ws", disk]]),
    mounts: [{ at: "/", workspace: "ws" }],
  })
  const root = await engine.openRoot("/")
  const writeBlocks = async (name: string, blocks: number, fill: number) => {
    const fd = await root.open(name, { access: "readwrite", create: true, truncate: true })
    await fd.write(new Uint8Array(blocks * BLOCK_SIZE).fill(fill), { offset: 0n })
    await fd.close()
  }

  try {
    await writeBlocks("saved.bin", 4, 1)
    await request({ type: KernelRequestType.SYNC })

    disk.blocks = disk.used + 32
    await writeBlocks("small.bin", 2, 2)
    await writeBlocks("large.bin", 64, 3)

    // First background sync fails with ENOSPC and arms the 1,000 ms retry timer.
    await clock.advanceTo(BG_SYNC_DEBOUNCE_MS)
    expect(engine.kernelSyncTimes).toEqual([BG_SYNC_DEBOUNCE_MS])
    expect(await readRecovered(disk.cloneAfterCrash(), "small.bin")).toBeUndefined()
    expect(clock.scheduledDelays.at(-1)).toBe(FIRST_COMMIT_RETRY_MS)

    // Deleting /large.bin supersedes the 1,000 ms retry timer with a 40 ms normal wake.
    const deleteAt = BG_SYNC_DEBOUNCE_MS + 100
    await clock.advanceTo(deleteAt)
    await request({ type: KernelRequestType.UNLINK, path: "/large.bin" })
    expect(clock.scheduledDelays.at(-1)).toBe(BG_SYNC_DEBOUNCE_MS)

    await clock.advanceTo(deleteAt + BG_SYNC_DEBOUNCE_MS)
    expect(engine.kernelSyncTimes).toEqual([BG_SYNC_DEBOUNCE_MS, deleteAt + BG_SYNC_DEBOUNCE_MS])
    expect(await readRecovered(disk.cloneAfterCrash(), "small.bin")).toBeDefined()
    expect(await readRecovered(disk.cloneAfterCrash(), "large.bin")).toBeUndefined()
    expect(clock.pendingCount).toBe(0)
  } finally {
    await root.close()
  }
})

test("activity and saves on disk B do not shorten or disturb retry backoff on disk A", async () => {
  const diskA = new ControllableDisk()
  const diskB = new ControllableDisk()
  const { clock, engine, request } = await createWorkerHarness({
    disks: new Map([
      ["a", diskA],
      ["b", diskB],
    ]),
    mounts: [
      { at: "/", workspace: "a" },
      { at: "/second", workspace: "b" },
    ],
  })

  diskA.full = true
  await request({
    type: KernelRequestType.WRITE_FILE,
    path: "/unsaved-a.txt",
    bytes: enc.encode("disk-a"),
  })

  // Initial save fails on disk A at t = 40 -> 1,000 ms retry fails at t = 1,040 -> 2,000 ms retry
  // armed for t = 3,040.
  await clock.advanceTo(BG_SYNC_DEBOUNCE_MS)
  await clock.advanceBy(FIRST_COMMIT_RETRY_MS)
  expect(diskA.refusals).toBe(2)
  expect(clock.scheduledDelays).toEqual([BG_SYNC_DEBOUNCE_MS, FIRST_COMMIT_RETRY_MS, 2_000])
  const diskARetryTarget = BG_SYNC_DEBOUNCE_MS + FIRST_COMMIT_RETRY_MS + 2_000

  // Continuous writes on disk B start at t = 1,240 ms. Disk B runs its own window while disk A's
  // 2,000 ms retry still fires on schedule at t = 3,040 and doubles to 4,000 ms (t = 7,040).
  const windowStart = clock.now() + 200
  await clock.advanceTo(windowStart)
  const rootB = await engine.openRoot("/second")
  const fileB = await rootB.open("stream-b.bin", { access: "readwrite", create: true })
  const stepCount = BG_SYNC_MAX_WAIT_MS / (BG_SYNC_DEBOUNCE_MS - 10) + 1
  const diskBVolume = engine.listMounts().find((m) => dec.decode(m.at) === "/second")!.volume!
  for (let step = 0; step <= stepCount; step++) {
    const now = windowStart + step * (BG_SYNC_DEBOUNCE_MS - 10)
    await clock.advanceTo(now)
    if ((engine.driverSyncTimes.get(diskBVolume)?.length ?? 0) === 1) break
    await fileB.write(makePattern(step), { offset: BigInt(step * CHUNK_BYTES) })
  }
  await fileB.close()
  await rootB.close()

  expect(engine.driverSyncTimes.get(diskBVolume)).toEqual([windowStart + BG_SYNC_MAX_WAIT_MS])
  expect(await readRecovered(diskB.cloneAfterCrash(), "stream-b.bin")).toBeDefined()

  // Disk A's 2,000 ms retry fired at t = 3,040 (not shortened by disk B!) and its 4,000 ms retry is
  // next at t = 7,040.
  expect(diskA.refusals).toBe(3)
  await clock.advanceTo(diskARetryTarget + 4_000 - 1)
  expect(diskA.refusals).toBe(3)
  await clock.advanceTo(diskARetryTarget + 4_000)
  expect(diskA.refusals).toBe(4)

  // Space returns on disk A -> next 8,000 ms retry lands it cleanly.
  diskA.full = false
  await clock.advanceBy(8_000)
  expect(dec.decode(await readRecovered(diskA.cloneAfterCrash(), "unsaved-a.txt"))).toBe("disk-a")
  expect(clock.pendingCount).toBe(0)
})

test("rejected operations without a state change start no window and do not disturb retry backoff", async () => {
  const disk = new ControllableDisk()
  const { clock, engine, request } = await createWorkerHarness({
    disks: new Map([["ws", disk]]),
    mounts: [{ at: "/", workspace: "ws" }],
  })

  await request({
    type: KernelRequestType.WRITE_FILE,
    path: "/existing.txt",
    bytes: enc.encode("keep"),
  })
  await clock.advanceTo(BG_SYNC_DEBOUNCE_MS)
  expect(engine.kernelSyncTimes).toEqual([BG_SYNC_DEBOUNCE_MS])
  const delaysAfterInitial = clock.scheduledDelays.length

  // Rejected exclusive write and missing unlink start no window and trigger no save.
  await expect(
    request({
      type: KernelRequestType.WRITE_FILE,
      path: "/existing.txt",
      bytes: enc.encode("nope"),
      exclusive: true,
    }),
  ).rejects.toMatchObject({ errno: Errno.EEXIST })
  await expect(request({ type: KernelRequestType.RMDIR, path: "/missing" })).rejects.toMatchObject({
    errno: Errno.ENOENT,
  })

  expect(clock.scheduledDelays.length).toBe(delaysAfterInitial)
  expect(clock.pendingCount).toBe(0)
  await clock.advanceBy(IDLE_SETTLE_MS)
  expect(engine.kernelSyncTimes).toEqual([BG_SYNC_DEBOUNCE_MS])

  // Under a failed commit with an active 2,000 ms retry timer, a refused ENOSPC write must not
  // start a window or shorten the retry timer.
  disk.full = true
  await request({
    type: KernelRequestType.WRITE_FILE,
    path: "/dirty.txt",
    bytes: enc.encode("unsaved"),
  })
  await clock.advanceBy(BG_SYNC_DEBOUNCE_MS)
  await clock.advanceBy(FIRST_COMMIT_RETRY_MS)
  expect(clock.scheduledDelays.at(-1)).toBe(2_000)
  const cancelsBefore = clock.cancelledCount
  const delaysBefore = clock.scheduledDelays.length
  const refusalsBefore = disk.refusals

  await clock.advanceBy(500)
  await expect(
    request({
      type: KernelRequestType.WRITE_FILE,
      path: "/refused.txt",
      bytes: enc.encode("rejected"),
    }),
  ).rejects.toMatchObject({ errno: Errno.ENOSPC })

  expect(clock.cancelledCount).toBe(cancelsBefore)
  expect(clock.scheduledDelays.length).toBe(delaysBefore)
  expect(clock.pendingCount).toBe(1)

  // Retry still fires at the original 2,000 ms deadline (1,500 ms remaining).
  await clock.advanceBy(1_499)
  expect(disk.refusals).toBe(refusalsBefore)
  await clock.advanceBy(1)
  expect(disk.refusals).toBe(refusalsBefore + 1)

  disk.full = false
})

test("explicit sync leaves a harmless earlier wake and never delays subsequent dirty work", async () => {
  const disk = new ControllableDisk()
  const { clock, engine, request } = await createWorkerHarness({
    disks: new Map([["ws", disk]]),
    mounts: [{ at: "/", workspace: "ws" }],
  })

  await request({
    type: KernelRequestType.WRITE_FILE,
    path: "/a.txt",
    bytes: enc.encode("a"),
  })
  await clock.advanceTo(10)
  await request({ type: KernelRequestType.SYNC })
  expect(dec.decode(await readRecovered(disk.cloneAfterCrash(), "a.txt"))).toBe("a")

  // Subsequent dirty write at t = 15 still lands at t = 55 (not pushed later by explicit sync).
  await clock.advanceTo(15)
  await request({
    type: KernelRequestType.WRITE_FILE,
    path: "/b.txt",
    bytes: enc.encode("b"),
  })
  await clock.advanceTo(BG_SYNC_DEBOUNCE_MS)
  expect(engine.kernelSyncTimes).toEqual([])
  await clock.advanceTo(15 + BG_SYNC_DEBOUNCE_MS)
  expect(engine.kernelSyncTimes).toEqual([15 + BG_SYNC_DEBOUNCE_MS])
  expect(dec.decode(await readRecovered(disk.cloneAfterCrash(), "b.txt"))).toBe("b")

  // Explicit sync with no further writes leaves at most one harmless earlier wake.
  const quietStart = clock.now() + 100
  await clock.advanceTo(quietStart)
  await request({
    type: KernelRequestType.WRITE_FILE,
    path: "/c.txt",
    bytes: enc.encode("c"),
  })
  await clock.advanceTo(quietStart + 10)
  await request({ type: KernelRequestType.SYNC })
  await clock.advanceTo(quietStart + BG_SYNC_DEBOUNCE_MS)
  expect(engine.kernelSyncTimes).toEqual([
    15 + BG_SYNC_DEBOUNCE_MS,
    quietStart + BG_SYNC_DEBOUNCE_MS,
  ])
  expect(clock.pendingCount).toBe(0)
})

test("disposal clears both normal and retry timers cleanly with zero lingering callbacks", async () => {
  const normalDisk = new ControllableDisk()
  const normal = await createWorkerHarness({
    disks: new Map([["normal", normalDisk]]),
    mounts: [{ at: "/", workspace: "normal" }],
  })
  await normal.request({
    type: KernelRequestType.WRITE_FILE,
    path: "/pending.txt",
    bytes: enc.encode("pending"),
  })
  expect(normal.clock.pendingCount).toBe(1)

  await normal.host.dispose()
  expect(normal.clock.pendingCount).toBe(0)
  const firedAfterNormalDispose = normal.clock.firedCount
  await normal.clock.advanceBy(IDLE_SETTLE_MS)
  expect(normal.clock.firedCount).toBe(firedAfterNormalDispose)
  expect(normal.engine.kernelSyncTimes).toEqual([])
  expect(dec.decode(await readRecovered(normalDisk.cloneAfterCrash(), "pending.txt"))).toBe(
    "pending",
  )

  const retryDisk = new ControllableDisk()
  const retry = await createWorkerHarness({
    disks: new Map([["retry", retryDisk]]),
    mounts: [{ at: "/", workspace: "retry" }],
  })
  retryDisk.full = true
  await retry.request({
    type: KernelRequestType.WRITE_FILE,
    path: "/retry.txt",
    bytes: enc.encode("retry"),
  })
  await retry.clock.advanceTo(BG_SYNC_DEBOUNCE_MS)
  expect(retry.clock.pendingCount).toBe(1)

  await retry.host.dispose().catch(() => {})
  expect(retry.clock.pendingCount).toBe(0)
  const firedAfterRetryDispose = retry.clock.firedCount
  await retry.clock.advanceBy(IDLE_SETTLE_MS)
  expect(retry.clock.firedCount).toBe(firedAfterRetryDispose)
})

test("park clears pending timer and window cleanly and reattach resumes writes made while parked", async () => {
  withBrowserStorage()
  const clock = new ControlledSyncClock()
  let engine!: ObservingEngine
  const Kernel = kernelWorkerClass({
    host: {
      backgroundSyncClock: clock,
      createEngine: (tmpfsBudget) => {
        engine = new ObservingEngine(clock, { tmpfsBudget })
        return engine
      },
    },
  })
  const page = new DrivenPage()
  const fs = new SharedFilesystem(
    {
      worker: () => new Kernel() as unknown as Worker,
      opfsIo: () => new TestOpfsWorker().asWorker(),
      storage: "opfs",
      name: "park-bg-sync",
      workspaceOwnership: { onBusy: "error", park: "hidden" },
    },
    undefined,
    undefined,
    false,
    new PageLifecycle(page),
  )
  parkCleanup.push(() => fs.dispose())
  await fs.ready()

  await fs.writeFile("/before-park.txt", "saved-by-park")
  expect(clock.pendingCount).toBe(1)

  page.emit(PageSignal.Hidden)
  await waitForFsState(fs, (state) => state.parked === true)
  expect(clock.pendingCount).toBe(0)

  const firedAtPark = clock.firedCount
  await clock.advanceBy(IDLE_SETTLE_MS)
  expect(clock.firedCount).toBe(firedAtPark)
  expect(engine.kernelSyncTimes).toEqual([])

  // An in-memory write while parked arms no timer until reattach.
  const root = await fs.root("/")
  const file = await root.open("before-park.txt", { access: "readwrite" })
  await file.write(enc.encode("written-parked"), { offset: 0n })
  expect(clock.pendingCount).toBe(0)
  await clock.advanceBy(IDLE_SETTLE_MS)
  expect(clock.firedCount).toBe(firedAtPark)

  // Reattaching schedules a fresh 40 ms debounce for the in-memory write.
  page.emit(PageSignal.Visible)
  await waitForFsState(fs, (state) => state.parked === false)
  expect(clock.pendingCount).toBe(1)
  expect(clock.scheduledDelays.at(-1)).toBe(BG_SYNC_DEBOUNCE_MS)

  await clock.advanceBy(BG_SYNC_DEBOUNCE_MS)
  expect(engine.kernelSyncTimes.length).toBe(1)
  expect(clock.pendingCount).toBe(0)

  await file.close()
  await root.close()

  // Parking again and disposing leaves zero lingering callbacks.
  await fs.writeFile("/second.txt", "before-second-park")
  expect(clock.pendingCount).toBe(1)
  page.emit(PageSignal.Hidden)
  await waitForFsState(fs, (state) => state.parked === true)
  expect(clock.pendingCount).toBe(0)

  await fs.dispose()
  expect(clock.pendingCount).toBe(0)
  const firedAtDispose = clock.firedCount
  await clock.advanceBy(IDLE_SETTLE_MS)
  expect(clock.firedCount).toBe(firedAtDispose)
})

async function createParkPauseHarness(
  primaryName: string,
  secondaryName: string | undefined,
  mountTmpfs: boolean,
): Promise<{
  storage: ReturnType<typeof withBrowserStorage>
  clock: ControlledSyncClock
  getEngine: () => ObservingEngine
  fs: SharedFilesystem
  page: DrivenPage
  holdVolumeAOp: (kind: (typeof OpfsIoKind)[keyof typeof OpfsIoKind]) => {
    entered: Promise<void>
    release: () => void
  }
  holdVolumeBPublish: () => { entered: Promise<void>; release: () => void }
}> {
  const storage = withBrowserStorage()
  const clock = new ControlledSyncClock()
  let engine!: ObservingEngine
  const engines: OpfsIoWorkerEngine[] = []
  const releases: Array<() => void> = []
  class GatedOpfsWorker extends TestOpfsWorker {
    override postMessage(message: Parameters<TestOpfsWorker["postMessage"]>[0]): void {
      super.postMessage(message)
      if (this.engine && !engines.includes(this.engine)) engines.push(this.engine)
    }
  }
  const Kernel = kernelWorkerClass({
    host: {
      backgroundSyncClock: clock,
      parkBudgetMs: SUBPROCESS_TEST_MS,
      createEngine: (tmpfsBudget) => {
        engine = new ObservingEngine(clock, { tmpfsBudget })
        return engine
      },
    },
  })
  const page = new DrivenPage()
  const fs = new SharedFilesystem(
    {
      worker: () => new Kernel() as unknown as Worker,
      opfsIo: () => new GatedOpfsWorker().asWorker(),
      storage: "opfs",
      name: primaryName,
      workspaceOwnership: { onBusy: "error", park: "hidden" },
    },
    undefined,
    undefined,
    false,
    new PageLifecycle(page),
  )
  parkCleanup.push(async () => {
    for (const release of releases) release()
    await fs.dispose()
  })
  await fs.ready()
  const engineA = engines.at(-1)!
  if (mountTmpfs) await fs.mounts.mount({ at: "/tmp", type: DriverKind.TMPFS })
  let engineB = engineA
  if (secondaryName !== undefined) {
    const enginesBeforeMount = engines.length
    const secondWorkspace = await createBrowserWorkspacesApi().create({ name: secondaryName })
    await fs.mounts.mount(diskMount(secondWorkspace.id))
    expect(engines.length).toBeGreaterThan(enginesBeforeMount)
    engineB = engines.at(-1)!
  }
  const holdIoOn = (
    targetEngine: OpfsIoWorkerEngine,
    kind: (typeof OpfsIoKind)[keyof typeof OpfsIoKind],
  ) => {
    const entered = Promise.withResolvers<void>()
    const releaseHold = Promise.withResolvers<void>()
    releases.push(releaseHold.resolve)
    const originalHandle = targetEngine.handle.bind(targetEngine)
    let holdNext = true
    targetEngine.handle = async (request) => {
      if (holdNext && request.kind === kind) {
        holdNext = false
        entered.resolve()
        await releaseHold.promise
      }
      return originalHandle(request)
    }
    return { entered: entered.promise, release: releaseHold.resolve }
  }
  return {
    storage,
    clock,
    getEngine: () => engine,
    fs,
    page,
    holdVolumeAOp: (kind) => holdIoOn(engineA, kind),
    holdVolumeBPublish: () => holdIoOn(engineB, OpfsIoKind.PUBLISH_ROOT),
  }
}

test("buffered write on an already-gated volume during closeGates is scheduled after reattach", async () => {
  const { clock, getEngine, fs, page, holdVolumeBPublish } = await createParkPauseHarness(
    "park-close-gates-a",
    "park-close-gates-b",
    false,
  )
  const engine = getEngine()

  await fs.writeFile("/a.txt", "before-park")
  await fs.writeFile("/mnt/b.txt", "before-park-b")

  // Pause volume B's park root publication so volume A is already gated while park.parked is false.
  const hold = holdVolumeBPublish()

  const root = await fs.root("/")
  const fileA = await root.open("a.txt", { access: "readwrite" })
  page.emit(PageSignal.Hidden)
  await hold.entered
  expect(fs.state.parked).not.toBe(true)

  // Land a buffered write on already-gated volume A before closeGates finishes.
  await fileA.write(enc.encode("during-close-gates"), { offset: 0n })
  hold.release()
  await waitForFsState(fs, (state) => state.parked === true)
  expect(clock.pendingCount).toBe(0)

  // Reattaching must schedule a normal background sync for volume A's uncommitted write.
  page.emit(PageSignal.Visible)
  await waitForFsState(fs, (state) => state.parked === false)
  expect(clock.pendingCount).toBe(1)
  expect(clock.scheduledDelays.at(-1)).toBe(BG_SYNC_DEBOUNCE_MS)

  await clock.advanceBy(BG_SYNC_DEBOUNCE_MS)
  expect(engine.kernelSyncTimes.length).toBe(1)
  expect(clock.pendingCount).toBe(0)

  await fileA.close()
  await root.close()
})

test("in-flight retry on disk A is independent of disk B and superseded cleanly by a delete on disk A", async () => {
  const diskA = new ControllableDisk()
  const diskB = new ControllableDisk()
  const { clock, request } = await createWorkerHarness({
    disks: new Map([
      ["b", diskB],
      ["a", diskA],
    ]),
    mounts: [
      { at: "/", workspace: "b" },
      { at: "/second", workspace: "a" },
    ],
  })

  await request({
    type: KernelRequestType.WRITE_FILE,
    path: "/second/removable.txt",
    bytes: enc.encode("drop-me"),
  })
  await request({ type: KernelRequestType.SYNC })

  diskA.full = true
  await request({
    type: KernelRequestType.WRITE_FILE,
    path: "/second/unsaved-a.txt",
    bytes: enc.encode("disk-a"),
  })

  // Advance disk A backoff through 1s, 2s, 4s, 8s so the 16s retry is next (whose next is 30s).
  await clock.advanceTo(BG_SYNC_DEBOUNCE_MS)
  for (const step of [FIRST_COMMIT_RETRY_MS, 2_000, 4_000, 8_000]) {
    await clock.advanceBy(step)
  }
  expect(clock.scheduledDelays.at(-1)).toBe(16_000)

  const retryEntered = Promise.withResolvers<void>()
  const releaseRetry = Promise.withResolvers<void>()
  const syncEntered = Promise.withResolvers<void>()
  const releaseSync = Promise.withResolvers<void>()
  try {
    // Hold the 16s retry in flight on disk A.
    diskA.beforeFullRefusal = async () => {
      retryEntered.resolve()
      await releaseRetry.promise
    }
    await clock.advanceBy(16_000)
    await retryEntered.promise

    // While disk A's retry is in flight, disk B writes and syncs independently without disturbing A.
    diskB.beforePublish = async () => {
      syncEntered.resolve()
      await releaseSync.promise
    }
    await request({
      type: KernelRequestType.WRITE_FILE,
      path: "/b.txt",
      bytes: enc.encode("disk-b"),
    })
    await clock.advanceBy(BG_SYNC_DEBOUNCE_MS)
    await syncEntered.promise
    releaseSync.resolve()
    await settleAsyncWork()
    expect(dec.decode(await readRecovered(diskB.cloneAfterCrash(), "b.txt"))).toBe("disk-b")

    // Settling disk A's failed 16s retry still backs off cleanly to 30s (unaffected by disk B).
    releaseRetry.resolve()
    await settleAsyncWork()
    expect(clock.pendingCount).toBe(1)
    expect(clock.scheduledDelays.at(-1)).toBe(MAX_COMMIT_RETRY_MS)

    // Now a real freeing delete on disk A supersedes disk A's armed 30s retry with a 40 ms wake,
    // and while a metadata-only chmod on a full disk must not shorten an armed retry timer.
    await request({ type: KernelRequestType.CHMOD, path: "/second/removable.txt", mode: 0o600 })
    expect(clock.scheduledDelays.at(-1)).toBe(MAX_COMMIT_RETRY_MS)

    await request({ type: KernelRequestType.UNLINK, path: "/second/removable.txt" })
    expect(clock.pendingCount).toBe(1)
    expect(clock.scheduledDelays.at(-1)).toBe(BG_SYNC_DEBOUNCE_MS)

    // 40 ms after the delete, disk A runs its quick recovery attempt and saves once space returns.
    diskA.full = false
    await clock.advanceBy(BG_SYNC_DEBOUNCE_MS)
    expect(clock.pendingCount).toBe(0)
    expect(dec.decode(await readRecovered(diskA.cloneAfterCrash(), "unsaved-a.txt"))).toBe("disk-a")
    expect(await readRecovered(diskA.cloneAfterCrash(), "removable.txt")).toBeUndefined()
  } finally {
    releaseRetry.resolve()
    releaseSync.resolve()
  }
})

test("metadata changes schedule background saves, cache invalidations alone do not, and replaced drivers stay isolated", async () => {
  const diskA = new ControllableDisk()
  const diskB1 = new ControllableDisk()
  const diskB2 = new ControllableDisk()
  let activeDiskB = diskB1
  const { clock, engine, request } = await createWorkerHarness({
    disks: (workspace) => (workspace === "a" ? diskA : activeDiskB),
    mounts: [
      { at: "/", workspace: "a" },
      { at: "/tmp", type: DriverKind.TMPFS },
    ],
  })
  await request({
    type: KernelRequestType.MKDIR,
    path: "/b",
    recursive: false,
    mode: 0o755,
  })
  await request({
    type: KernelRequestType.WRITE_FILE,
    path: "/meta.txt",
    bytes: enc.encode("hello"),
  })
  await request({ type: KernelRequestType.SYNC })
  await clock.advanceBy(BG_SYNC_DEBOUNCE_MS)
  const syncsBefore = engine.kernelSyncTimes.length
  const publishesBefore = diskA.publishes

  // Writes to tmpfs and mounting onto an existing mount point (pure cache invalidation, no disk
  // mutation) start no disk save.
  await request({
    type: KernelRequestType.WRITE_FILE,
    path: "/tmp/scratch.txt",
    bytes: enc.encode("tmpfs-only"),
  })
  expect(clock.pendingCount).toBe(0)
  await request({
    type: KernelRequestType.MOUNT_ADD,
    spec: { at: "/b", type: DriverKind.DISKFS, workspace: "b", createMountPoint: false },
  })
  expect(clock.pendingCount).toBe(0)
  expect(engine.kernelSyncTimes.length).toBe(syncsBefore)

  // Metadata change (chmod) on disk A schedules a normal 40 ms background save and persists mode.
  await request({ type: KernelRequestType.CHMOD, path: "/meta.txt", mode: 0o600 })
  expect(clock.pendingCount).toBe(1)
  await clock.advanceBy(BG_SYNC_DEBOUNCE_MS)
  expect(engine.kernelSyncTimes.length).toBe(syncsBefore + 1)
  expect(diskA.publishes).toBe(publishesBefore + 1)
  const reopened = await DiskfsDriver.open(diskA.cloneAfterCrash(), { formatIfEmpty: false })
  try {
    const rootEngine = new VfsEngine()
    await rootEngine.mount({ at: "/", driver: reopened })
    const st = await rootEngine.statPath("/meta.txt")
    expect(st.mode & 0o777).toBe(0o600)
  } finally {
    await reopened.release()
  }

  // Dirty disk B1, unmount it (releasing B1), then mount replacement B2 under the SAME volumeId.
  await request({
    type: KernelRequestType.WRITE_FILE,
    path: "/b/one.txt",
    bytes: enc.encode("from-b1"),
  })
  expect(clock.pendingCount).toBe(1)
  const mountB1 = engine.listMounts().find((m) => dec.decode(m.at) === "/b")!
  await request({ type: KernelRequestType.MOUNT_REMOVE, mountId: mountB1.id })

  activeDiskB = diskB2
  await request({
    type: KernelRequestType.MOUNT_ADD,
    spec: { at: "/b", type: DriverKind.DISKFS, workspace: "b", createMountPoint: false },
  })
  const b2PublishesBefore = diskB2.publishes
  const syncsBeforeWake = engine.kernelSyncTimes.length
  await clock.advanceBy(BG_SYNC_DEBOUNCE_MS)
  // Stale timer from retired B1 must never dispatch or publish on replacement B2!
  expect(engine.kernelSyncTimes.length).toBe(syncsBeforeWake)
  expect(diskB2.publishes).toBe(b2PublishesBefore)
  expect(clock.pendingCount).toBe(0)
})

test("4 MiB buffered write on an already-gated volume during closeGates does not wedge park or tmpfs", async () => {
  const { clock, getEngine, fs, page, holdVolumeBPublish } = await createParkPauseHarness(
    "park-pressure-a",
    "park-pressure-b",
    true,
  )
  const engine = getEngine()

  await fs.writeFile("/a.bin", "init")
  await fs.writeFile("/mnt/b.txt", "before-park-b")

  const hold = holdVolumeBPublish()

  const root = await fs.root("/")
  const fileA = await root.open("a.bin", { access: "readwrite" })
  page.emit(PageSignal.Hidden)
  await hold.entered
  expect(fs.state.parked).not.toBe(true)

  // Write 4 MiB (1,024 blocks) on already-gated volume A while volume B is still closing gates.
  const fourMib = new Uint8Array(1_024 * BLOCK_SIZE).fill(0x5a)
  await fileA.write(fourMib, { offset: 0n })
  hold.release()
  await waitForFsState(fs, (state) => state.parked === true)

  // Neither volume A's commitChain nor the global mutationChain (tmpfs) may be wedged while parked.
  await fileA.write(enc.encode("tail"), { offset: BigInt(fourMib.byteLength) })
  await fs.writeFile("/tmp/alive.txt", "ok")
  expect(dec.decode(await fs.readFile("/tmp/alive.txt"))).toBe("ok")

  // Reattach schedules and commits volume A's pending writes cleanly.
  page.emit(PageSignal.Visible)
  await waitForFsState(fs, (state) => state.parked === false)
  expect(clock.pendingCount).toBe(1)
  await clock.advanceBy(BG_SYNC_DEBOUNCE_MS)
  expect(engine.kernelSyncTimes.length).toBeGreaterThanOrEqual(1)

  await fileA.close()
  await root.close()
})

test("unmounting the last owned disk prunes scheduler state eagerly and on wake", async () => {
  const clock = new ControlledSyncClock()
  const synced: BackgroundSyncDriver[] = []
  let owned = true
  let canSync = true
  const driverA: BackgroundSyncDriver = {
    awaitsRetry: false,
    hasPendingWrites: true,
    isHolding: false,
    isWorkingEpoch: () => true,
  }
  const driverB: BackgroundSyncDriver = {
    awaitsRetry: false,
    hasPendingWrites: false,
    isHolding: false,
    isWorkingEpoch: () => true,
  }
  const scheduler = new BackgroundSyncScheduler<BackgroundSyncDriver>(
    {
      canSync: () => canSync,
      isParked: () => false,
      isOwnedDriver: (driver) => owned && (driver === driverA || driver === driverB),
      ownedDrivers: () => (owned ? [driverA, driverB] : []),
      syncDriver: async (driver) => {
        synced.push(driver)
        return { kind: "volatile", throughMutation: 0n }
      },
      syncPressureEpoch: async () => undefined,
    },
    clock,
  )

  // Last owned disk unmounts while a wake is armed without forgetDriver: onWake must prune it.
  scheduler.noteChange(driverA, true)
  expect(clock.pendingCount).toBe(1)
  owned = false
  canSync = false
  await clock.advanceBy(BG_SYNC_DEBOUNCE_MS)
  expect(synced).toEqual([])
  expect(clock.pendingCount).toBe(0)

  // Re-enabling ownership and triggering work on driverB must never resurrect pruned driverA.
  owned = true
  canSync = true
  scheduler.noteChange(driverB, true)
  await clock.advanceBy(BG_SYNC_DEBOUNCE_MS)
  expect(synced).toEqual([driverB])

  // Eager forgetDriver cancels an armed timer and removes the driver immediately.
  scheduler.noteChange(driverA, true)
  expect(clock.pendingCount).toBe(1)
  scheduler.forgetDriver(driverA)
  expect(clock.pendingCount).toBe(0)
  await clock.advanceBy(IDLE_SETTLE_MS)
  expect(synced).toEqual([driverB])

  // End-to-end Worker host: unmounting the sole Diskfs mount cancels its armed timer eagerly.
  const disk = new ControllableDisk()
  const harness = await createWorkerHarness({
    disks: new Map([["solo", disk]]),
    mounts: [
      { at: "/", type: DriverKind.TMPFS },
      { at: "/solo", workspace: "solo" },
    ],
  })
  await harness.request({
    type: KernelRequestType.WRITE_FILE,
    path: "/solo/item.txt",
    bytes: enc.encode("hello"),
  })
  expect(harness.clock.pendingCount).toBe(1)
  const mount = harness.engine.listMounts().find((m) => dec.decode(m.at) === "/solo")!
  await harness.request({ type: KernelRequestType.MOUNT_REMOVE, mountId: mount.id })
  expect(harness.clock.pendingCount).toBe(0)
  await harness.clock.advanceBy(IDLE_SETTLE_MS)
  expect(harness.clock.pendingCount).toBe(0)
})

const KernelParkRaceMode = Object.freeze({
  NORMAL: "normal",
  RETRY: "retry",
} as const)
type KernelParkRaceMode = (typeof KernelParkRaceMode)[keyof typeof KernelParkRaceMode]

function installExtentQuotaFailureHook(storage: {
  hooks: { write?: (fileName: string) => void }
}): void {
  storage.hooks.write = (fileName) => {
    if (!isDiskfsOpfsExtentName(fileName)) return
    throw new DOMException("Quota exceeded", "QuotaExceededError")
  }
}

test.each([{ mode: KernelParkRaceMode.NORMAL }, { mode: KernelParkRaceMode.RETRY }])(
  "queued $mode kernel background sync behind park() does not wedge commitChain or mutationChain",
  async ({ mode }) => {
    const { storage, clock, getEngine, fs, page, holdVolumeAOp } = await createParkPauseHarness(
      `park-kernel-race-${mode}`,
      undefined,
      true,
    )
    const engine = getEngine()
    const rootMount = engine.listMounts().find((m) => dec.decode(m.at) === "/")!
    const driverA = engine.getDriverForMount(rootMount.id) as DiskfsDriver

    await fs.writeFile("/a.txt", "init")
    await fs.sync()

    const root = await engine.openRoot("/")
    const fileA = await root.open("a.txt", { access: "readwrite" })
    if (mode === KernelParkRaceMode.RETRY) installExtentQuotaFailureHook(storage)
    try {
      await fileA.write(enc.encode("before-park"), { offset: 0n })
      if (mode === KernelParkRaceMode.RETRY) {
        await clock.advanceBy(BG_SYNC_DEBOUNCE_MS)
        while (!driverA.awaitsRetry || clock.pendingCount === 0) await settleAsyncWork()
        expect(driverA.awaitsRetry).toBe(true)
        expect(clock.scheduledDelays.at(-1)).toBe(FIRST_COMMIT_RETRY_MS)
        storage.hooks.write = undefined
      } else {
        expect(clock.pendingCount).toBe(1)
      }

      // Pause park()'s commitInternal() before closeGate(): for retry, pause in WRITE_RUNS while
      // awaitsRetry is still true so the retry wake dispatches onto commitChain.
      const hold = holdVolumeAOp(
        mode === KernelParkRaceMode.RETRY ? OpfsIoKind.WRITE_RUNS : OpfsIoKind.PUBLISH_ROOT,
      )
      page.emit(PageSignal.Hidden)
      await hold.entered
      expect(fs.state.parked).not.toBe(true)
      expect(driverA.isHolding).toBe(false)

      // Queue a buffered write and a kernel background sync wake on commitChain behind park().
      const queuedWrite = fileA.write(enc.encode("queued-before-gate"), { offset: 0n })
      await settleAsyncWork()
      const syncsBeforeWake = engine.kernelSyncTimes.length
      await clock.advanceBy(
        mode === KernelParkRaceMode.RETRY ? FIRST_COMMIT_RETRY_MS : BG_SYNC_DEBOUNCE_MS,
      )
      expect(engine.kernelSyncTimes.length).toBe(syncsBeforeWake + 1)

      hold.release()
      await waitForFsState(fs, (state) => state.parked === true)
      await queuedWrite
      expect(driverA.isHolding).toBe(true)
      expect(driverA.hasPendingWrites).toBe(true)

      // Neither commitChain nor VfsEngine.mutationChain may wedge while parked.
      await fileA.write(enc.encode("while-parked-ok-now!"), { offset: 0n })
      await fs.writeFile("/tmp/alive.txt", "ok")
      expect(dec.decode(await fs.readFile("/tmp/alive.txt"))).toBe("ok")

      // Reattach schedules and durably commits the buffered write.
      const commitBeforeReattach = driverA.currentCommitSequence
      page.emit(PageSignal.Visible)
      await waitForFsState(fs, (state) => state.parked === false)
      expect(driverA.hasPendingWrites).toBe(true)
      expect(clock.pendingCount).toBe(1)
      expect(clock.scheduledDelays.at(-1)).toBe(BG_SYNC_DEBOUNCE_MS)

      const syncsBeforePostReattach = engine.kernelSyncTimes.length
      await clock.advanceBy(BG_SYNC_DEBOUNCE_MS)
      expect(engine.kernelSyncTimes.length).toBe(syncsBeforePostReattach + 1)
      while (driverA.currentCommitSequence === commitBeforeReattach) await settleAsyncWork()
      expect(driverA.currentCommitSequence).toBeGreaterThan(commitBeforeReattach)
      expect(driverA.hasPendingWrites).toBe(false)
      expect(clock.pendingCount).toBe(0)
      expect(dec.decode((await root.readFile("a.txt")).bytes)).toBe("while-parked-ok-now!")
    } finally {
      storage.hooks.write = undefined
      await fileA.close()
      await root.close()
    }
  },
)

test("syncAll(KERNEL) skips holding volumes without wedging while explicit page sync still waits at gate", async () => {
  const { getEngine, fs, page } = await createParkPauseHarness(
    "park-sync-all-kernel",
    undefined,
    true,
  )
  const engine = getEngine()
  const rootMount = engine.listMounts().find((m) => dec.decode(m.at) === "/")!
  const driverA = engine.getDriverForMount(rootMount.id) as DiskfsDriver

  await fs.writeFile("/a.txt", "init")
  await fs.sync()

  const root = await engine.openRoot("/")
  const fileA = await root.open("a.txt", { access: "readwrite" })
  try {
    page.emit(PageSignal.Hidden)
    await waitForFsState(fs, (state) => state.parked === true)

    await fileA.write(enc.encode("parked-dirty"), { offset: 0n })
    expect(driverA.hasPendingWrites).toBe(true)

    // Best-effort kernel syncAll skips holding volumes cleanly and leaves dirty work intact.
    const kernelResults = await engine.syncAll(SyncCaller.KERNEL)
    const durableForA = kernelResults.filter(
      (res) => res.kind === "durable" && res.volume === driverA.volumeId,
    )
    expect(durableForA).toEqual([])
    expect(driverA.hasPendingWrites).toBe(true)

    await fs.writeFile("/tmp/after-kernel-sync.txt", "ok")
    expect(dec.decode(await fs.readFile("/tmp/after-kernel-sync.txt"))).toBe("ok")

    // Explicit page sync must NOT falsely skip while parked; it waits until reattach.
    let explicitSettled = false
    const explicitSync = fs.sync().then((res) => {
      explicitSettled = true
      return res
    })
    await settleAsyncWork()
    expect(explicitSettled).toBe(false)

    const commitBeforeReattach = driverA.currentCommitSequence
    page.emit(PageSignal.Visible)
    await waitForFsState(fs, (state) => state.parked === false)

    const pageResults: readonly SyncResult[] = await explicitSync
    expect(explicitSettled).toBe(true)
    expect(
      pageResults.some((res) => res.kind === "durable" && res.volume === driverA.volumeId),
    ).toBe(true)
    expect(driverA.currentCommitSequence).toBeGreaterThan(commitBeforeReattach)
    expect(driverA.hasPendingWrites).toBe(false)
    expect(dec.decode((await root.readFile("a.txt")).bytes)).toBe("parked-dirty")
  } finally {
    await fileA.close()
    await root.close()
  }
})

async function writeRootFile(
  root: Awaited<ReturnType<VfsEngine["openRoot"]>>,
  name: string,
  bytes: Uint8Array,
): Promise<void> {
  const handle = await root.open(name, { create: true, truncate: true, access: "readwrite" })
  try {
    await handle.write(bytes, { offset: 0n })
  } finally {
    await handle.close()
  }
}

test("syncBackground rejects with fault and rolls back when volume is both holding and faulted", async () => {
  // Pre-chain fault precedence: a volume whose gate is closed AND faulted must reject with its fault.
  const diskA = new ControllableDisk()
  const driverA = await DiskfsDriver.open(diskA, { formatIfEmpty: true })
  const engineA = new VfsEngine()
  await engineA.mount({ at: "/", driver: driverA })
  const rootA = await engineA.openRoot("/")
  try {
    await writeRootFile(rootA, "f.txt", enc.encode("committed"))
    await driverA.sync(BigInt(Number.MAX_SAFE_INTEGER))
    await writeRootFile(rootA, "f.txt", enc.encode("uncommitted"))
    expect(driverA.hasPendingWrites).toBe(true)

    diskA.holding = true
    diskA.faulted = true
    await expect(engineA.syncDriver(driverA, SyncCaller.KERNEL)).rejects.toThrow(
      "Publication faulted",
    )
    expect(driverA.isFaulted).toBe(true)
    // Wait for queued fault settlement rollback on commitChain and confirm uncommitted write dropped.
    await settleAsyncWork()
    expect(driverA.hasPendingWrites).toBe(false)
  } finally {
    await rootA.close()
    await driverA.release().catch(() => undefined)
    await diskA.close()
  }

  // On-chain / post-barrier fault precedence: a background sync waiting behind a barrier must
  // reject if the volume becomes both holding and faulted before the next sync step.
  const diskB = new ControllableDisk()
  const driverB = await DiskfsDriver.open(diskB, { formatIfEmpty: true })
  const engineB = new VfsEngine()
  await engineB.mount({ at: "/", driver: driverB })
  const rootB = await engineB.openRoot("/")
  const barrierEntered = Promise.withResolvers<void>()
  const releaseBarrier = Promise.withResolvers<void>()
  try {
    await writeRootFile(rootB, "b.txt", enc.encode("v1"))
    diskB.beforePublish = async () => {
      diskB.beforePublish = undefined
      barrierEntered.resolve()
      await releaseBarrier.promise
    }
    const firstSync = driverB.sync(BigInt(Number.MAX_SAFE_INTEGER))
    await barrierEntered.promise

    await writeRootFile(rootB, "b.txt", enc.encode("v2"))
    const bgSync = engineB.syncDriver(driverB, SyncCaller.KERNEL)
    await settleAsyncWork()

    diskB.holding = true
    diskB.loss = new Error("detached storage lost")
    diskB.faulted = true
    releaseBarrier.resolve()
    await firstSync

    await expect(bgSync).rejects.toThrow("detached storage lost")
    expect(driverB.isFaulted).toBe(true)
  } finally {
    releaseBarrier.resolve()
    await rootB.close()
    await driverB.release().catch(() => undefined)
    await diskB.close()
  }
})

/** A volume with a watch on it, and a way to hold the queue its watch events wait in. */
async function watchedVolume(watches = new VfsWatchManager()) {
  const engine = new VfsEngine({ watches })
  const driver = await DiskfsDriver.open(new FaultingMemoryDisk(), { formatIfEmpty: true })
  await engine.mount({ at: "/", driver })
  const other = await engine.mount({
    at: "/other",
    driver: new TmpfsDriver(),
    createMountPoint: true,
  })
  const root = await engine.openRoot("/")
  await writeRootFile(root, "a.txt", enc.encode("first"))
  await root.sync()
  const file = await root.open("a.txt", { access: "readwrite" })
  const batches: WatchBatch[] = []
  const events = root.watch()[Symbol.asyncIterator]()
  const reading = (async () => {
    for (;;) {
      const { done, value } = await events.next()
      if (done) return
      batches.push(value)
    }
  })()
  const gate = Promise.withResolvers<void>()
  let unmounting: Promise<void> | undefined
  /** Hold the queue, as a directory operation stuck on another volume does. A write waits in it. */
  const holdQueue = () => {
    unmounting = engine.unmount(other.id, { beforeDriverRelease: () => gate.promise })
  }
  parkCleanup.push(async () => {
    gate.resolve()
    await unmounting
    await events.return?.()
    await reading
    await file.close()
    await root.close()
    await driver.release()
  })
  return { engine, driver, root, file, batches, holdQueue, resume: gate.resolve }
}

const BACKGROUND_SAVES = {
  "a background save": (engine: VfsEngine, driver: DiskfsDriver) =>
    engine.syncDriver(driver, SyncCaller.KERNEL),
  "a pressure save": (engine: VfsEngine, driver: DiskfsDriver, epoch: Promise<CommitReceipt>) =>
    engine.syncDriverEpoch(driver, epoch),
} as const

test.each(Object.entries(BACKGROUND_SAVES))(
  "%s does not wait for its watch event, which still comes in order",
  async (_name, save) => {
    const { engine, driver, root, file, batches, holdQueue, resume } = await watchedVolume()
    let epoch!: Promise<CommitReceipt>
    const stop = engine.onDriverChange((_driver, _room, pressure) => {
      if (pressure) epoch = pressure.epoch
    })
    await file.write(enc.encode("second"), { offset: 0n })
    stop()
    holdQueue()
    const receipt = await save(engine, driver, epoch)
    expect(receipt?.kind).toBe("durable")
    const later = root.mkdir("later")
    await settleAsyncWork()
    // The save is done, and its event waits behind the held operation.
    expect(batches.map(({ kind }) => kind)).toEqual(["changes"])

    resume()
    await later
    await settleAsyncWork()
    expect(batches.map(({ kind }) => kind)).toEqual(["changes", "durable", "changes"])
    expect(batches[1]).toMatchObject({ receipt })
  },
)

test("a sync somebody asked for resolves only once its watch event was sent", async () => {
  const { engine, driver, file, batches, holdQueue, resume } = await watchedVolume()
  await file.write(enc.encode("second"), { offset: 0n })
  holdQueue()
  let synced = false
  const sync = engine.syncDriver(driver, SyncCaller.PAGE).then(() => (synced = true))
  await settleAsyncWork()
  expect(driver.hasPendingWrites).toBe(false)
  expect(synced).toBe(false)
  resume()
  await sync
  await settleAsyncWork()
  expect(batches.at(-1)?.kind).toBe("durable")
})

test("a watch event that fails is logged for a background save and rejects a sync asked for", async () => {
  const failure = new Error("watch failed")
  class FailingWatches extends VfsWatchManager {
    failing = false
    override emitDurableForDriver(...args: Parameters<VfsWatchManager["emitDurableForDriver"]>) {
      if (this.failing) throw failure
      super.emitDurableForDriver(...args)
    }
  }
  const watches = new FailingWatches()
  const { engine, driver, file } = await watchedVolume(watches)
  const errors = spyOn(console, "error").mockImplementation(() => {})
  parkCleanup.push(async () => errors.mockRestore())
  watches.failing = true
  await file.write(enc.encode("second"), { offset: 0n })
  expect((await engine.syncDriver(driver, SyncCaller.KERNEL))?.kind).toBe("durable")
  await settleAsyncWork()
  expect(errors.mock.calls).toEqual([["Durable watch event failed", failure]])
  await file.write(enc.encode("third"), { offset: 0n })
  await expect(engine.syncDriver(driver, SyncCaller.PAGE)).rejects.toBe(failure)
  expect(errors).toHaveBeenCalledTimes(1)
})

/** A disk whose saves fail, one at a time, when the test says so. */
function failingDisk() {
  const clock = new ControlledSyncClock()
  const driver: BackgroundSyncDriver = {
    awaitsRetry: true,
    hasPendingWrites: true,
    isHolding: false,
    isWorkingEpoch: () => false,
  }
  const saves: (() => void)[] = []
  const scheduler = new BackgroundSyncScheduler(
    {
      canSync: () => true,
      isParked: () => false,
      isOwnedDriver: () => true,
      ownedDrivers: () => [driver],
      syncDriver: () =>
        new Promise((_, reject) => saves.push(() => reject(new Error("still no room")))),
      syncPressureEpoch: async () => undefined,
    },
    clock,
  )
  const fail = async (save: number) => {
    saves[save]!()
    await settleAsyncWork()
  }
  return { clock, driver, saves, scheduler, fail }
}

test("shutdown makes a waiting retry at once, and no more after it fails", async () => {
  const { clock, driver, saves, scheduler, fail } = failingDisk()
  scheduler.noteChange(driver, false)
  expect(saves).toHaveLength(0)
  scheduler.beginShutdown()
  await clock.advanceBy(0)
  expect(saves).toHaveLength(1)
  await fail(0)
  scheduler.noteChange(driver, false)
  await clock.advanceBy(10 * MAX_COMMIT_RETRY_MS)
  expect(saves).toHaveLength(1)
  // Disposal says so again after the page did.
  scheduler.beginShutdown()
  scheduler.noteChange(driver, false)
  await clock.advanceBy(10 * MAX_COMMIT_RETRY_MS)
  expect(saves).toHaveLength(1)
  expect(clock.pendingCount).toBe(0)
})

test("from shutdown on, a disk with writes saves without the usual delay", async () => {
  const clock = new ControlledSyncClock()
  const dirtyDriver = (): BackgroundSyncDriver => ({
    awaitsRetry: false,
    hasPendingWrites: true,
    isHolding: false,
    isWorkingEpoch: () => false,
  })
  const before = dirtyDriver()
  const after = dirtyDriver()
  const saved: BackgroundSyncDriver[] = []
  const scheduler = new BackgroundSyncScheduler(
    {
      canSync: () => true,
      isParked: () => false,
      isOwnedDriver: () => true,
      ownedDrivers: () => [before, after],
      syncDriver: async (driver) => {
        saved.push(driver)
        return { kind: "durable", volume: "disk", commit: 1n, throughMutation: 1n }
      },
      syncPressureEpoch: async () => undefined,
    },
    clock,
  )
  scheduler.noteChange(before)
  await clock.advanceBy(0)
  expect(saved).toEqual([])
  scheduler.beginShutdown()
  await clock.advanceBy(0)
  expect(saved).toEqual([before])
  scheduler.noteChange(after)
  await clock.advanceBy(0)
  expect(saved).toEqual([before, after])
  expect(clock.pendingCount).toBe(0)
})

test("a retry running when shutdown begins gets its last one without the long backoff", async () => {
  const { clock, driver, saves, scheduler, fail } = failingDisk()
  scheduler.noteChange(driver, false)
  while (saves.length < 7) {
    await clock.advanceBy(MAX_COMMIT_RETRY_MS)
    if (saves.length < 7) await fail(saves.length - 1)
  }
  scheduler.beginShutdown()
  await fail(6)
  await clock.advanceBy(FIRST_COMMIT_RETRY_MS)
  expect(saves).toHaveLength(8)
  await fail(7)
  await clock.advanceBy(10 * MAX_COMMIT_RETRY_MS)
  expect(saves).toHaveLength(8)
})
