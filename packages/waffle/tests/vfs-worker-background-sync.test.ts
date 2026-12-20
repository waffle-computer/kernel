import { afterEach, expect, setDefaultTimeout, test } from "bun:test"
import { SharedFilesystem } from "../browser/shared-fs.js"
import type { SharedFilesystemState } from "../browser/shared-fs-state.js"
import type { ExtentDisk, ExtentWriteBatchItem } from "../vfs/diskfs/disk.js"
import { DiskfsDriver, FaultingMemoryDisk } from "../vfs/diskfs/index.js"
import { OpfsIoKind } from "../vfs/diskfs/opfs-layout.js"
import type { OpfsIoWorkerEngine } from "../vfs/diskfs/opfs-io-worker.js"
import { SyncCaller } from "../vfs/engine-helpers.js"
import { VfsEngine } from "../vfs/engine.js"
import { Errno } from "../vfs/errno.js"
import { PageLifecycle, PageSignal } from "../vfs/ownership/page-lifecycle.js"
import { BLOCK_SIZE, DriverKind, StorageBackend } from "../vfs/types.js"
import {
  BG_SYNC_DEBOUNCE_MS,
  BG_SYNC_MAX_WAIT_MS,
  FIRST_COMMIT_RETRY_MS,
  MAX_COMMIT_RETRY_MS,
  type BackgroundSyncClock,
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
}

/** Memory disk that can refuse batches (`ENOSPC`) or hold root publication on demand. */
class ControllableDisk extends FaultingMemoryDisk {
  full = false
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
  readonly disks: ReadonlyMap<string, ExtentDisk>
  readonly mounts: readonly { readonly at: string; readonly workspace: string }[]
}): Promise<MountedHarness> {
  const clock = new ControlledSyncClock(options.minDelayMs ?? 0)
  let engine!: ObservingEngine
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
      const disk = options.disks.get(workspace)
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
      mounts: options.mounts.map((entry) => ({
        at: entry.at,
        type: DriverKind.DISKFS,
        workspace: entry.workspace,
        createMountPoint: entry.at !== "/",
      })),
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

function expectChunkRange(bytes: Uint8Array, chunkCount: number): void {
  expect(bytes.byteLength).toBe(chunkCount * CHUNK_BYTES)
  for (let step = 0; step < chunkCount; step++) {
    const offset = step * CHUNK_BYTES
    const expectedFill = (step % 251) + 1
    expect(bytes[offset]).toBe(expectedFill)
    expect(bytes[offset + CHUNK_BYTES - 1]).toBe(expectedFill)
  }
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
    await file.write(makePattern(step), { offset: BigInt(step * CHUNK_BYTES) })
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

  const window1Chunks = Math.floor(window1SyncTime! / WRITE_INTERVAL_MS)
  expect(window1Bytes).toBeDefined()
  expectChunkRange(window1Bytes!, window1Chunks)

  const window2Chunks = Math.floor(engine.kernelSyncTimes[1]! / WRITE_INTERVAL_MS)
  expect(window2Bytes).toBeDefined()
  expectChunkRange(window2Bytes!, window2Chunks)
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

test("normal work supersedes a retry timer with its own window and reschedules remaining retries", async () => {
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

  // Initial save fails on disk A -> 1,000 ms retry fails -> 2,000 ms retry armed.
  await clock.advanceTo(BG_SYNC_DEBOUNCE_MS)
  await clock.advanceBy(FIRST_COMMIT_RETRY_MS)
  expect(diskA.refusals).toBe(2)
  expect(clock.scheduledDelays).toEqual([BG_SYNC_DEBOUNCE_MS, FIRST_COMMIT_RETRY_MS, 2_000])

  // Continuous writes on disk B start at t = 1,240 ms, superseding the 2,000 ms retry timer and
  // owning a fresh 5 s window [1240, 6240].
  const windowStart = clock.now() + 200
  await clock.advanceTo(windowStart)
  const rootB = await engine.openRoot("/second")
  const fileB = await rootB.open("stream-b.bin", { access: "readwrite", create: true })
  const stepCount = BG_SYNC_MAX_WAIT_MS / (BG_SYNC_DEBOUNCE_MS - 10) + 1
  for (let step = 0; step <= stepCount; step++) {
    const now = windowStart + step * (BG_SYNC_DEBOUNCE_MS - 10)
    await clock.advanceTo(now)
    if (engine.kernelSyncTimes.length === 2) break
    await fileB.write(makePattern(step), { offset: BigInt(step * CHUNK_BYTES) })
  }
  await fileB.close()
  await rootB.close()

  expect(engine.kernelSyncTimes).toEqual([BG_SYNC_DEBOUNCE_MS, windowStart + BG_SYNC_MAX_WAIT_MS])
  expect(await readRecovered(diskB.cloneAfterCrash(), "stream-b.bin")).toBeDefined()

  // Disk A still awaits retry, so the resulting attempt schedules a clean 1 s -> 2 s backoff.
  expect(clock.scheduledDelays.at(-1)).toBe(FIRST_COMMIT_RETRY_MS)
  const refusalsAfterNormal = diskA.refusals
  await clock.advanceBy(FIRST_COMMIT_RETRY_MS)
  expect(diskA.refusals).toBe(refusalsAfterNormal + 1)
  expect(clock.scheduledDelays.at(-1)).toBe(2_000)

  diskA.full = false
  await clock.advanceBy(2_000)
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

test("buffered write on an already-gated volume during closeGates is scheduled after reattach", async () => {
  withBrowserStorage()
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
      name: "park-close-gates-a",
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
  const enginesBeforeMount = engines.length
  const secondWorkspace = await createBrowserWorkspacesApi().create({ name: "park-close-gates-b" })
  await fs.mounts.mount(diskMount(secondWorkspace.id))
  expect(engines.length).toBeGreaterThan(enginesBeforeMount)

  await fs.writeFile("/a.txt", "before-park")
  await fs.writeFile("/mnt/b.txt", "before-park-b")

  // Pause volume B's park root publication so volume A is already gated while park.parked is false.
  const entered = Promise.withResolvers<void>()
  const releaseB = Promise.withResolvers<void>()
  releases.push(releaseB.resolve)
  const engineB = engines.at(-1)!
  const originalHandle = engineB.handle.bind(engineB)
  let holdNextPublish = true
  engineB.handle = async (request) => {
    if (holdNextPublish && request.kind === OpfsIoKind.PUBLISH_ROOT) {
      holdNextPublish = false
      entered.resolve()
      await releaseB.promise
    }
    return originalHandle(request)
  }

  const root = await fs.root("/")
  const fileA = await root.open("a.txt", { access: "readwrite" })
  page.emit(PageSignal.Hidden)
  await entered.promise
  expect(fs.state.parked).not.toBe(true)

  // Land a buffered write on already-gated volume A before closeGates finishes.
  await fileA.write(enc.encode("during-close-gates"), { offset: 0n })
  releaseB.resolve()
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

test("superseded in-flight retryCommits cannot arm a stale retry timer over a newer syncAll", async () => {
  const diskA = new ControllableDisk()
  const diskB = new ControllableDisk()
  const { clock, engine, request } = await createWorkerHarness({
    disks: new Map([
      ["b", diskB],
      ["a", diskA],
    ]),
    mounts: [
      { at: "/", workspace: "b" },
      { at: "/second", workspace: "a" },
    ],
  })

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
  const retry2Entered = Promise.withResolvers<void>()
  const releaseRetry2 = Promise.withResolvers<void>()
  const sync2Entered = Promise.withResolvers<void>()
  const releaseSync2 = Promise.withResolvers<void>()
  try {
    // Hold the 16s retryCommits() in flight on disk A.
    diskA.beforeFullRefusal = async () => {
      retryEntered.resolve()
      await releaseRetry.promise
    }
    await clock.advanceBy(16_000)
    await retryEntered.promise

    // While retryCommits() is in flight, write to disk B and start a newer syncAll() held on disk B.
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
    expect(engine.kernelSyncTimes.length).toBe(2)

    // Settling the superseded retryCommits() must NOT arm a stale 30s timer while syncAll() runs.
    releaseRetry.resolve()
    await settleAsyncWork()
    expect(clock.pendingCount).toBe(0)

    // Case 1: disk A is still full when syncAll() finishes -> arms a clean 1,000 ms retry (not 30s).
    releaseSync.resolve()
    await settleAsyncWork()
    expect(clock.pendingCount).toBe(1)
    expect(clock.scheduledDelays.at(-1)).toBe(FIRST_COMMIT_RETRY_MS)

    // Case 2: repeat with disk A recovering during syncAll() -> zero dangling retry timer.
    diskA.beforeFullRefusal = async () => {
      retry2Entered.resolve()
      await releaseRetry2.promise
    }
    await clock.advanceBy(FIRST_COMMIT_RETRY_MS)
    await retry2Entered.promise

    diskB.beforePublish = async () => {
      sync2Entered.resolve()
      await releaseSync2.promise
    }
    await request({
      type: KernelRequestType.WRITE_FILE,
      path: "/b2.txt",
      bytes: enc.encode("disk-b2"),
    })
    await clock.advanceBy(BG_SYNC_DEBOUNCE_MS)
    await sync2Entered.promise

    // Superseded retry fails while newer syncAll is in flight; disk A recovers before syncAll finishes.
    releaseRetry2.resolve()
    await settleAsyncWork()
    expect(clock.pendingCount).toBe(0)

    diskA.full = false
    releaseSync2.resolve()
    await settleAsyncWork()
    expect(clock.pendingCount).toBe(0)
    expect(dec.decode(await readRecovered(diskA.cloneAfterCrash(), "unsaved-a.txt"))).toBe("disk-a")
  } finally {
    releaseRetry.resolve()
    releaseSync.resolve()
    releaseRetry2.resolve()
    releaseSync2.resolve()
  }
})
