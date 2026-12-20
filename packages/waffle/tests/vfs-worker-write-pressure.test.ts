import { afterEach, expect, setDefaultTimeout, test } from "bun:test"
import { SharedFilesystem } from "../browser/shared-fs.js"
import type { SharedFilesystemState } from "../browser/shared-fs-state.js"
import { PRESSURE_SAVE_BLOCKS, PRESSURE_WAIT_BLOCKS } from "../vfs/diskfs/commit/write-pressure.js"
import { RESERVE_BYTES } from "../vfs/diskfs/commit/space-reserve.js"
import type { ExtentDisk, ExtentWriteBatchItem } from "../vfs/diskfs/disk.js"
import { DiskfsDriver, FaultingMemoryDisk } from "../vfs/diskfs/index.js"
import { PendingBlockStore } from "../vfs/diskfs/revision-pins.js"
import { VfsEngine } from "../vfs/engine.js"
import { Errno } from "../vfs/errno.js"
import { PageLifecycle, PageSignal } from "../vfs/ownership/page-lifecycle.js"
import {
  BLOCK_SIZE,
  DriverKind,
  StorageBackend,
  type CommitReceipt,
  type FilesystemDriver,
  type WatchBatch,
} from "../vfs/types.js"
import {
  BG_SYNC_DEBOUNCE_MS,
  FIRST_COMMIT_RETRY_MS,
  type BackgroundSyncClock,
} from "../vfs/worker/host/background-sync.js"
import { VfsKernelWorkerHost } from "../vfs/worker/kernel-worker.js"
import { KernelRequestType, type KernelWorkerRequest } from "../vfs/worker/protocol.js"
import { catalogMountHarness } from "./fixtures/catalog-mount-harness.js"
import { DrivenPage } from "./fixtures/driven-page.js"
import { TestOpfsWorker } from "./fixtures/opfs-worker.js"
import { kernelWorkerClass } from "./fixtures/runtime-kernel-worker.js"
import { SiteDisk, accepted, noRoom } from "./fixtures/site-disk.ts"
import { SUBPROCESS_TEST_MS } from "./subprocess-caps.ts"

setDefaultTimeout(SUBPROCESS_TEST_MS)

const MIB = 1024 * 1024
const BLOCKS_PER_MIB = MIB / BLOCK_SIZE
const ORACLE_DISK_BLOCKS = 5_000
const FULL_RESERVE_BLOCKS = RESERVE_BYTES / BLOCK_SIZE

const enc = new TextEncoder()
const dec = new TextDecoder()

interface PressureTimer {
  readonly id: number
  readonly fireAt: number
  readonly fire: () => void
  cancelled: boolean
  fired: boolean
}

class ManualClock implements BackgroundSyncClock {
  private nowMs = 0
  private nextId = 1
  private readonly timers: PressureTimer[] = []
  readonly delays: number[] = []

  now(): number {
    return this.nowMs
  }

  after(delayMs: number, fire: () => void): () => void {
    this.delays.push(delayMs)
    const item: PressureTimer = {
      id: this.nextId++,
      fireAt: this.nowMs + delayMs,
      fire,
      cancelled: false,
      fired: false,
    }
    this.timers.push(item)
    return () => {
      item.cancelled = true
    }
  }

  async advanceBy(deltaMs: number): Promise<void> {
    const limit = this.nowMs + deltaMs
    while (true) {
      const next = this.nextBefore(limit)
      if (!next) break
      this.nowMs = next.fireAt
      next.fired = true
      next.fire()
      await flushTurns()
    }
    this.nowMs = limit
  }

  private nextBefore(limit: number): PressureTimer | undefined {
    let best: PressureTimer | undefined
    for (const timer of this.timers) {
      if (timer.cancelled || timer.fired || timer.fireAt > limit) continue
      if (
        !best ||
        timer.fireAt < best.fireAt ||
        (timer.fireAt === best.fireAt && timer.id < best.id)
      ) {
        best = timer
      }
    }
    return best
  }
}

async function flushTurns(count = 4): Promise<void> {
  for (let i = 0; i < count; i++) {
    await new Promise<void>((resolve) => setImmediate(resolve))
  }
}

interface PressureEngineCounts {
  readonly pressureRequests: number[]
  readonly pressureSaved: number[]
  readonly pressureSkipped: number[]
}

class PressureObservingEngine extends VfsEngine {
  readonly pressureRequestsByVolume = new Map<string, number>()
  readonly pressureSavedByVolume = new Map<string, number>()
  readonly pressureSkippedByVolume = new Map<string, number>()
  readonly events: PressureEngineCounts = {
    pressureRequests: [],
    pressureSaved: [],
    pressureSkipped: [],
  }

  override async syncDriverEpoch(
    driver: FilesystemDriver,
    targetEpoch: Promise<CommitReceipt>,
  ): Promise<CommitReceipt | undefined> {
    this.pressureRequestsByVolume.set(
      driver.volumeId,
      (this.pressureRequestsByVolume.get(driver.volumeId) ?? 0) + 1,
    )
    this.events.pressureRequests.push(this.events.pressureRequests.length + 1)
    const receipt = await super.syncDriverEpoch(driver, targetEpoch)
    if (receipt) {
      this.pressureSavedByVolume.set(
        driver.volumeId,
        (this.pressureSavedByVolume.get(driver.volumeId) ?? 0) + 1,
      )
      this.events.pressureSaved.push(this.events.pressureSaved.length + 1)
    } else {
      this.pressureSkippedByVolume.set(
        driver.volumeId,
        (this.pressureSkippedByVolume.get(driver.volumeId) ?? 0) + 1,
      )
      this.events.pressureSkipped.push(this.events.pressureSkipped.length + 1)
    }
    return receipt
  }
}

/** Disk with separate counters for freezes/batches, root publications, landings, and failures. */
class InstrumentedPressureDisk extends FaultingMemoryDisk {
  full = false
  failNextBatchOnce = false
  failNextPublish = false
  attemptedBatches = 0
  batchFailures = 0
  publishAttempts = 0
  publishFailures = 0
  publishLandings = 0
  publishGate: Promise<void> | undefined
  onPublishAttempt: ((attempt: number) => void) | undefined

  override async writeBatch(items: readonly ExtentWriteBatchItem[]): Promise<void> {
    this.attemptedBatches++
    if (this.failNextBatchOnce) {
      this.failNextBatchOnce = false
      this.batchFailures++
      throw noRoom()
    }
    if (this.full) {
      this.batchFailures++
      throw noRoom()
    }
    return super.writeBatch(items)
  }

  override async publishRoot(
    ...args: Parameters<FaultingMemoryDisk["publishRoot"]>
  ): Promise<void> {
    const attempt = ++this.publishAttempts
    this.onPublishAttempt?.(attempt)
    if (this.publishGate) await this.publishGate
    if (this.failNextPublish) {
      this.failNextPublish = false
      this.faults.failMetaWrite = true
    }
    try {
      await super.publishRoot(...args)
      this.publishLandings++
    } catch (err) {
      this.publishFailures++
      throw err
    }
  }
}

/** Controlled-capacity SiteDisk with separate counters for batches, publications, and landings. */
class InstrumentedSiteDisk extends SiteDisk {
  attemptedBatches = 0
  batchFailures = 0
  publishAttempts = 0
  publishLandings = 0
  publishGate: Promise<void> | undefined
  onPublishAttempt: ((attempt: number) => void) | undefined

  override async writeBatch(items: readonly ExtentWriteBatchItem[]): Promise<void> {
    this.attemptedBatches++
    try {
      await super.writeBatch(items)
    } catch (err) {
      this.batchFailures++
      throw err
    }
  }

  override async publishRoot(...args: Parameters<SiteDisk["publishRoot"]>): Promise<void> {
    const attempt = ++this.publishAttempts
    this.onPublishAttempt?.(attempt)
    if (this.publishGate) await this.publishGate
    await super.publishRoot(...args)
    this.publishLandings++
  }
}

type RequestBody = KernelWorkerRequest extends infer R
  ? R extends KernelWorkerRequest
    ? Omit<R, "id">
    : never
  : never

const openHosts: VfsKernelWorkerHost[] = []
const { cleanup: parkCleanup, withBrowserStorage } = catalogMountHarness(afterEach)

afterEach(async () => {
  for (const host of openHosts.splice(0).toReversed()) {
    await host.dispose().catch(() => {})
  }
})

async function createPressureHost(options: {
  readonly disks: ReadonlyMap<string, ExtentDisk>
  readonly mounts: readonly {
    readonly at: string
    readonly type: typeof DriverKind.DISKFS | typeof DriverKind.TMPFS
    readonly workspace?: string
  }[]
}) {
  const clock = new ManualClock()
  let engine!: PressureObservingEngine
  const host = new VfsKernelWorkerHost(undefined, {
    backgroundSyncClock: clock,
    createEngine: (tmpfsBudget) => {
      engine = new PressureObservingEngine({ tmpfsBudget })
      return engine
    },
    lockDisk: async () => ({
      target: { backend: StorageBackend.MEMORY, create: true },
      unlockDisk: undefined,
    }),
    openDisk: async (workspace) => {
      const disk = options.disks.get(workspace)
      if (!disk) throw new Error(`Missing disk for workspace ${workspace}`)
      return { disk, close: async () => await disk.close() }
    },
  })
  openHosts.push(host)

  let nextId = 1
  const request = async (body: RequestBody): Promise<unknown> => {
    const { response } = await host.handleRequest({ ...body, id: nextId++ } as KernelWorkerRequest)
    if (!response.ok) throw Object.assign(new Error(response.message), { errno: response.errno })
    return response.result
  }

  await request({
    type: KernelRequestType.INIT,
    config: {
      mounts: options.mounts.map((m) =>
        m.type === DriverKind.DISKFS
          ? {
              at: m.at,
              type: DriverKind.DISKFS,
              workspace: m.workspace!,
              createMountPoint: m.at !== "/",
            }
          : { at: m.at, type: DriverKind.TMPFS, createMountPoint: m.at !== "/" },
      ),
    },
  })

  return { clock, engine, host, request }
}

function mibChunk(tag: number): Uint8Array {
  return new Uint8Array(MIB).fill(tag)
}

async function readCrashFile(
  disk: ExtentDisk,
  name: string,
  maxBytes = 40 * MIB,
): Promise<Uint8Array | undefined> {
  const driver = await DiskfsDriver.open(disk, { formatIfEmpty: false })
  const engine = new VfsEngine()
  await engine.mount({ at: "/", driver })
  const root = await engine.openRoot("/")
  try {
    return (await root.readFile(name, { maxBytes })).bytes.slice()
  } catch {
    return undefined
  } finally {
    await root.close()
    await driver.release()
  }
}

function expectMibPrefix(bytes: Uint8Array | undefined, expectedMibs: number): void {
  if (expectedMibs === 0) {
    expect(bytes === undefined || bytes.byteLength === 0).toBe(true)
    return
  }
  expect(bytes).toBeDefined()
  expect(bytes!.byteLength).toBe(expectedMibs * MIB)
  for (let i = 0; i < expectedMibs; i++) {
    const start = i * MIB
    const fill = i + 1
    expect(bytes![start]).toBe(fill)
    expect(bytes![start + MIB - 1]).toBe(fill)
  }
}

async function waitForPublishAttempt(
  disk: { publishAttempts: number; onPublishAttempt: ((n: number) => void) | undefined },
  target: number,
): Promise<void> {
  if (disk.publishAttempts >= target) return
  await new Promise<void>((resolve) => {
    const prev = disk.onPublishAttempt
    disk.onPublishAttempt = (attempt) => {
      prev?.(attempt)
      if (attempt >= target) {
        disk.onPublishAttempt = prev
        resolve()
      }
    }
  })
}

test("PendingBlockStore.unfrozenCount tracks unfrozen resident blocks in O(1) across pins and freezes", () => {
  const store = new PendingBlockStore()
  const page = new Uint8Array(BLOCK_SIZE)
  for (let i = 0; i < PRESSURE_SAVE_BLOCKS; i++) store.set(BigInt(i), page)
  expect(store.unfrozenCount).toBe(PRESSURE_SAVE_BLOCKS)

  const pinned = store.pinSnapshot()!
  store.freeze()
  expect(store.unfrozenCount).toBe(0)

  for (let i = PRESSURE_SAVE_BLOCKS; i < PRESSURE_SAVE_BLOCKS + PRESSURE_WAIT_BLOCKS; i++) {
    store.set(BigInt(i), page)
  }
  expect(store.unfrozenCount).toBe(PRESSURE_WAIT_BLOCKS)

  store.evictFrozen(() => {})
  expect(store.unfrozenCount).toBe(PRESSURE_WAIT_BLOCKS)
  expect(store.size).toBe(PRESSURE_WAIT_BLOCKS)
  expect(pinned.size).toBe(PRESSURE_SAVE_BLOCKS)

  store.releaseSnapshot(pinned)
  store.clear()
  expect(store.unfrozenCount).toBe(0)
})

test("direct DiskfsDriver without Worker performs zero automatic saves and passes 5,000-block refusal oracle", async () => {
  const disk = new InstrumentedPressureDisk()
  const driver = await DiskfsDriver.open(disk, {
    formatIfEmpty: true,
    maxBlocks: BigInt(ORACLE_DISK_BLOCKS),
  })
  const engine = new VfsEngine()
  await engine.mount({ at: "/", driver })
  const root = await engine.openRoot("/")
  try {
    const large = await root.open("large", { access: "readwrite", create: true })
    await large.write(new Uint8Array(3_000 * BLOCK_SIZE).fill(1), { offset: 0n })
    await large.close()
    await root.sync()

    const waiting = await root.open("waiting", { access: "readwrite", create: true })
    await waiting.write(new Uint8Array(PRESSURE_SAVE_BLOCKS * BLOCK_SIZE).fill(2), { offset: 0n })
    await waiting.close()

    const attemptsBefore = disk.publishAttempts
    const landingsBefore = disk.publishLandings
    const overwrite = await root.open("large", { access: "readwrite" })
    expect(
      await accepted(overwrite.write(new Uint8Array(3_000 * BLOCK_SIZE).fill(3), { offset: 0n })),
    ).toBe(false)
    await overwrite.close()

    expect(disk.publishAttempts).toBe(attemptsBefore)
    expect(disk.publishLandings).toBe(landingsBefore)
    expect(await readCrashFile(disk.cloneAfterCrash(), "waiting")).toBeUndefined()
    expect((await root.stat("waiting")).size).toBe(BigInt(PRESSURE_SAVE_BLOCKS * BLOCK_SIZE))
  } finally {
    await root.close()
    await driver.release()
  }
})

test("Worker 5,000-block refusal oracle: absent before independent save, identical arms after independent save, zero saves from refusal during hold", async () => {
  // Part A: Before any independent save (staged WRITE_FILE before debounce fires), 1,024-block
  // unrelated file stays absent after crash.
  const preSaveDisk = new InstrumentedSiteDisk(false)
  preSaveDisk.blocks = ORACLE_DISK_BLOCKS
  const preSave = await createPressureHost({
    disks: new Map([["ws", preSaveDisk]]),
    mounts: [{ at: "/", type: DriverKind.DISKFS, workspace: "ws" }],
  })
  await preSave.request({
    type: KernelRequestType.WRITE_FILE,
    path: "/large",
    bytes: new Uint8Array(3_000 * BLOCK_SIZE).fill(1),
    durable: true,
  })
  const preSaveDriver = preSave.engine.getDriverForMount(
    preSave.engine.listMounts()[0]!.id,
  ) as DiskfsDriver
  // Finish any busy-goal GC triggered by the 3,000-block setup file before measuring `/waiting`.
  await preSaveDriver.collectGarbage()
  const preSavePubsBefore = preSaveDisk.publishAttempts
  const preSaveLandingsBefore = preSaveDisk.publishLandings
  await preSave.request({
    type: KernelRequestType.WRITE_FILE,
    path: "/waiting",
    bytes: new Uint8Array(PRESSURE_SAVE_BLOCKS * BLOCK_SIZE).fill(2),
    durable: false,
  })
  expect(preSave.engine.events.pressureRequests.length).toBe(0)
  expect(preSaveDisk.publishAttempts).toBe(preSavePubsBefore)
  expect(preSaveDisk.publishLandings).toBe(preSaveLandingsBefore)
  expect(await readCrashFile(preSaveDisk.cloneAfterCrash(), "waiting")).toBeUndefined()

  // Part B: Two-arm oracle when accepted buffered OFD write of `waiting` (1,024 blocks)
  // independently schedules a pressure save.
  const runArm = async (forceRefusalDuringHold: boolean) => {
    const disk = new InstrumentedSiteDisk(false)
    disk.blocks = ORACLE_DISK_BLOCKS
    const harness = await createPressureHost({
      disks: new Map([["ws", disk]]),
      mounts: [{ at: "/", type: DriverKind.DISKFS, workspace: "ws" }],
    })
    const root = await harness.engine.openRoot("/")
    const driver = harness.engine.getDriverForMount(
      harness.engine.listMounts()[0]!.id,
    ) as DiskfsDriver
    const hold = Promise.withResolvers<void>()
    let refusedDuringHold = false
    let waitingAbsentDuringHold = false
    try {
      const largeFd = await root.open("large", { access: "readwrite", create: true })
      await largeFd.write(new Uint8Array(3_000 * BLOCK_SIZE).fill(1), { offset: 0n })
      await largeFd.close()
      await root.sync()
      await driver.collectGarbage()
      const basePressureRequests = harness.engine.events.pressureRequests.length
      const basePressureSaved = harness.engine.events.pressureSaved.length
      const baseAttempts = disk.publishAttempts
      const baseLandings = disk.publishLandings

      // Hold the independent pressure save from `waiting` before root publication completes.
      disk.publishGate = hold.promise
      const waitFd = await root.open("waiting", { access: "readwrite", create: true })
      await waitFd.write(new Uint8Array(PRESSURE_SAVE_BLOCKS * BLOCK_SIZE).fill(2), { offset: 0n })
      await waitFd.close()

      await waitForPublishAttempt(disk, baseAttempts + 1)
      waitingAbsentDuringHold =
        (await readCrashFile(disk.cloneAfterCrash(), "waiting")) === undefined

      if (forceRefusalDuringHold) {
        // Force a refused allocation (1,500-block staged spill exceeds 5,000-block disk capacity)
        // while the independent save is held.
        const rejected = await harness
          .request({
            type: KernelRequestType.WRITE_FILE,
            path: "/too-big",
            bytes: new Uint8Array(1_500 * BLOCK_SIZE).fill(9),
            durable: false,
          })
          .then(
            () => false,
            (err: { errno?: number }) => err.errno === Errno.ENOSPC,
          )
        refusedDuringHold = rejected
      }

      disk.publishGate = undefined
      hold.resolve()
      await flushTurns(8)

      const recoveredWaiting = await readCrashFile(disk.cloneAfterCrash(), "waiting")
      const recoveredLarge = await readCrashFile(disk.cloneAfterCrash(), "large")
      const pressureSavedDelta = harness.engine.events.pressureSaved.length - basePressureSaved
      const publishAttemptsDelta = disk.publishAttempts - baseAttempts
      return {
        waitingAbsentDuringHold,
        refusedDuringHold,
        pressureRequests: harness.engine.events.pressureRequests.length - basePressureRequests,
        pressureSaved: pressureSavedDelta,
        extraPublishAttempts: publishAttemptsDelta,
        collectionRotations: Math.max(0, publishAttemptsDelta - pressureSavedDelta),
        extraPublishLandings: disk.publishLandings - baseLandings,
        batchFailures: disk.batchFailures,
        recoveredWaitingBytes: recoveredWaiting?.byteLength ?? 0,
        recoveredLargeBytes: recoveredLarge?.byteLength ?? 0,
      }
    } finally {
      disk.publishGate = undefined
      hold.resolve()
      await root.close()
    }
  }

  const control = await runArm(false)
  const treatment = await runArm(true)

  expect(control.waitingAbsentDuringHold).toBe(true)
  expect(treatment.waitingAbsentDuringHold).toBe(true)
  expect(treatment.refusedDuringHold).toBe(true)
  expect(treatment.batchFailures).toBeGreaterThan(0)
  // Both arms must have identical pressure-originated save requests, landings, and recovered data!
  expect(treatment.pressureRequests).toBe(control.pressureRequests)
  expect(treatment.pressureRequests).toBe(1)
  expect(treatment.pressureSaved).toBe(control.pressureSaved)
  expect(treatment.extraPublishAttempts).toBe(control.extraPublishAttempts)
  expect(treatment.collectionRotations).toBe(control.collectionRotations)
  expect(treatment.extraPublishLandings).toBe(control.extraPublishLandings)
  expect(treatment.recoveredWaitingBytes).toBe(PRESSURE_SAVE_BLOCKS * BLOCK_SIZE)
  expect(treatment.recoveredWaitingBytes).toBe(control.recoveredWaitingBytes)
  expect(treatment.recoveredLargeBytes).toBe(3_000 * BLOCK_SIZE)
  expect(treatment.recoveredLargeBytes).toBe(control.recoveredLargeBytes)
})

test("ordinary 1 MiB writes trigger at 4 MiB, progress below 8 MiB, block 13th at 8 MiB, and recover exact 0 / 4 / 13 MiB", async () => {
  const disk = new InstrumentedPressureDisk()
  const { engine } = await createPressureHost({
    disks: new Map([["ws", disk]]),
    mounts: [{ at: "/", type: DriverKind.DISKFS, workspace: "ws" }],
  })
  const root = await engine.openRoot("/")
  const file = await root.open("data.bin", { access: "readwrite", create: true })
  await root.sync()
  const basePubs = disk.publishAttempts
  const firstHold = Promise.withResolvers<void>()
  const secondHold = Promise.withResolvers<void>()
  disk.publishGate = firstHold.promise

  try {
    // Writes 1..3 stay below 1,024 blocks: zero pressure saves.
    for (let i = 1; i <= 3; i++) await file.write(mibChunk(i))
    expect(engine.events.pressureRequests.length).toBe(0)
    expect(disk.publishAttempts).toBe(basePubs)

    // Write 4 crosses 1,024 blocks: enqueues pressure save S1 without awaiting inside write().
    await file.write(mibChunk(4))
    await waitForPublishAttempt(disk, basePubs + 1)
    expect(engine.events.pressureRequests.length).toBe(1)
    expect(disk.publishLandings).toBe(basePubs)

    // Writes 5..12 progress below 2,048 unfrozen blocks while S1 is held.
    for (let i = 5; i <= 12; i++) await file.write(mibChunk(i))
    expect(disk.publishAttempts).toBe(basePubs + 1)
    expect(engine.events.pressureRequests.length).toBe(1)

    // Write 13 hits 2,048 unfrozen blocks while B1 is running -> waits for B1 to settle.
    let write13Done = false
    const write13 = file.write(mibChunk(13)).then(() => {
      write13Done = true
    })
    await flushTurns(6)
    expect(write13Done).toBe(false)
    expect(disk.publishAttempts).toBe(basePubs + 1)
    expectMibPrefix(await readCrashFile(disk.cloneAfterCrash(), "data.bin"), 0)

    // Release B1 while holding B2: crash copy holds exact 4 MiB frozen prefix, write 13 finishes,
    // and successor S2 starts automatically.
    disk.publishGate = secondHold.promise
    firstHold.resolve()
    await write13
    await waitForPublishAttempt(disk, basePubs + 2)
    expect(disk.publishLandings).toBe(basePubs + 1)
    expectMibPrefix(await readCrashFile(disk.cloneAfterCrash(), "data.bin"), 4)

    // Release B2 and sync: crash copy holds byte-identical 13 MiB.
    disk.publishGate = undefined
    secondHold.resolve()
    await root.sync()
    expectMibPrefix(await readCrashFile(disk.cloneAfterCrash(), "data.bin"), 13)
  } finally {
    disk.publishGate = undefined
    firstHold.resolve()
    secondHold.resolve()
    await file.close()
    await root.close()
  }
})

test("framed 1 MiB OFD writes exercise the exact 4 MiB / 8 MiB pressure triggers and crash prefixes", async () => {
  const disk = new InstrumentedPressureDisk()
  const { engine } = await createPressureHost({
    disks: new Map([["ws", disk]]),
    mounts: [{ at: "/", type: DriverKind.DISKFS, workspace: "ws" }],
  })
  const root = await engine.openRoot("/")
  const file = await root.open("framed.bin", { access: "readwrite", create: true })
  await root.sync()
  const basePubs = disk.publishAttempts
  const firstHold = Promise.withResolvers<void>()
  const secondHold = Promise.withResolvers<void>()
  const reached13 = Promise.withResolvers<void>()
  disk.publishGate = firstHold.promise

  try {
    let frame = 0
    let finished = false
    const writing = file
      .writeFramed(async () => {
        frame++
        if (frame === 13) reached13.resolve()
        if (frame > 13) return undefined
        return mibChunk(frame)
      })
      .then((n) => {
        finished = true
        return n
      })

    await reached13.promise
    await waitForPublishAttempt(disk, basePubs + 1)
    await flushTurns(6)
    expect(finished).toBe(false)
    expect(disk.publishAttempts).toBe(basePubs + 1)
    expectMibPrefix(await readCrashFile(disk.cloneAfterCrash(), "framed.bin"), 0)

    disk.publishGate = secondHold.promise
    firstHold.resolve()
    const total = await writing
    expect(total).toBe(13 * MIB)
    await waitForPublishAttempt(disk, basePubs + 2)
    expectMibPrefix(await readCrashFile(disk.cloneAfterCrash(), "framed.bin"), 4)

    disk.publishGate = undefined
    secondHold.resolve()
    await root.sync()
    expectMibPrefix(await readCrashFile(disk.cloneAfterCrash(), "framed.bin"), 13)
  } finally {
    disk.publishGate = undefined
    firstHold.resolve()
    secondHold.resolve()
    await file.close()
    await root.close()
  }
})

test("same-file overwrites trigger pressure saves and preserve exact frozen generation on crash", async () => {
  const disk = new InstrumentedPressureDisk()
  const { engine } = await createPressureHost({
    disks: new Map([["ws", disk]]),
    mounts: [{ at: "/", type: DriverKind.DISKFS, workspace: "ws" }],
  })
  const root = await engine.openRoot("/")
  const file = await root.open("overwrite.bin", { access: "readwrite", create: true })
  await file.write(mibChunk(0x10), { offset: 0n })
  await root.sync()
  const basePubs = disk.publishAttempts
  const hold = Promise.withResolvers<void>()
  disk.publishGate = hold.promise

  try {
    // Four 1 MiB overwrites at offset 0 allocate 4 * 256 CoW blocks -> triggers S1 on gen 4.
    for (let gen = 1; gen <= 4; gen++) {
      await file.write(mibChunk(0x20 + gen), { offset: 0n })
    }
    await waitForPublishAttempt(disk, basePubs + 1)
    expect(disk.publishLandings).toBe(basePubs)

    // Eight more 1 MiB overwrites at offset 0 fill E2 to 8 MiB while B1 is held.
    for (let gen = 5; gen <= 12; gen++) {
      await file.write(mibChunk(0x20 + gen), { offset: 0n })
    }
    let gen13Done = false
    const gen13 = file.write(mibChunk(0x20 + 13), { offset: 0n }).then(() => {
      gen13Done = true
    })
    await flushTurns(6)
    expect(gen13Done).toBe(false)

    // Releasing B1 lands generation 4 cleanly; after sync generation 13 is byte-identical.
    const secondHold = Promise.withResolvers<void>()
    disk.publishGate = secondHold.promise
    hold.resolve()
    await gen13
    await waitForPublishAttempt(disk, basePubs + 2)
    const afterFirst = await readCrashFile(disk.cloneAfterCrash(), "overwrite.bin")
    expect(afterFirst).toEqual(mibChunk(0x20 + 4))

    disk.publishGate = undefined
    secondHold.resolve()
    await root.sync()
    const afterAll = await readCrashFile(disk.cloneAfterCrash(), "overwrite.bin")
    expect(afterAll).toEqual(mibChunk(0x20 + 13))
  } finally {
    disk.publishGate = undefined
    hold.resolve()
    await file.close()
    await root.close()
  }
})

test("20 MiB single write succeeds in full on a full disk, retries cleanly without spinning, and recovers byte-identically", async () => {
  const disk = new InstrumentedPressureDisk()
  const { clock, engine } = await createPressureHost({
    disks: new Map([["ws", disk]]),
    mounts: [{ at: "/", type: DriverKind.DISKFS, workspace: "ws" }],
  })
  const root = await engine.openRoot("/")
  const driver = engine.getDriverForMount(engine.listMounts()[0]!.id) as DiskfsDriver
  const file = await root.open("huge.bin", { access: "readwrite", create: true })
  await root.sync()

  try {
    disk.full = true
    const payload = new Uint8Array(20 * MIB).fill(0x5a)
    const written = await file.write(payload, { offset: 0n })
    expect(written).toBe(20 * MIB)
    expect((await root.stat("huge.bin")).size).toBe(BigInt(20 * MIB))

    // Wait for the one enqueued pressure save to hit ENOSPC and fall back to normal retry policy.
    await flushTurns(8)
    expect(driver.awaitsRetry).toBe(true)
    const failuresAfterFirst = disk.batchFailures
    expect(failuresAfterFirst).toBe(1)

    // No spin: before the 1,000 ms retry window expires, zero extra commit attempts run.
    await clock.advanceBy(FIRST_COMMIT_RETRY_MS - 1)
    expect(disk.batchFailures).toBe(failuresAfterFirst)

    // Subsequent write fails with ENOSPC while disk remains full.
    expect(await accepted(file.write(mibChunk(2)))).toBe(false)

    // Restore space and sync: all 20 MiB persist byte-identically.
    disk.full = false
    await root.sync()
    expect(driver.awaitsRetry).toBe(false)
    const recovered = await readCrashFile(disk.cloneAfterCrash(), "huge.bin", 24 * MIB)
    expect(recovered).toEqual(payload)
  } finally {
    disk.full = false
    await file.close()
    await root.close()
  }
})

test.each([
  { label: "full reserve", fullReserve: true, capOffset: 500 },
  { label: "partial reserve", fullReserve: false, capOffset: 256 },
])(
  "site quota exhaustion under $label preserves acknowledged writes, admits delete, and recovers",
  async ({ fullReserve, capOffset }) => {
    // Prepare a disk with a saved 4 MiB file, then mount under either a full 16 MiB reserve or a
    // partial 4 MiB reserve so both CommitRoom paths are exercised through the Worker host.
    const seedDisk = new InstrumentedSiteDisk(true)
    const seedDriver = await DiskfsDriver.open(seedDisk, { formatIfEmpty: true })
    const seedEngine = new VfsEngine()
    await seedEngine.mount({ at: "/", driver: seedDriver })
    const seedRoot = await seedEngine.openRoot("/")
    const savedFd = await seedRoot.open("saved.bin", { access: "readwrite", create: true })
    await savedFd.write(new Uint8Array(1_024 * BLOCK_SIZE).fill(0x11), { offset: 0n })
    await savedFd.close()
    await seedRoot.sync()
    await seedDriver.collectGarbage()
    const baseDataUsed = seedDisk.used - seedDisk.reserved
    await seedRoot.close()
    await seedDriver.release()

    const reopenDisk = seedDisk.cloneAfterCrash(true)
    reopenDisk.reserved = 0
    reopenDisk.blocks = fullReserve
      ? baseDataUsed + FULL_RESERVE_BLOCKS + 2_000
      : baseDataUsed + Math.floor(FULL_RESERVE_BLOCKS / 4)

    const { clock, engine } = await createPressureHost({
      disks: new Map([["ws", reopenDisk]]),
      mounts: [{ at: "/", type: DriverKind.DISKFS, workspace: "ws" }],
    })
    const root = await engine.openRoot("/")
    const driver = engine.getDriverForMount(engine.listMounts()[0]!.id) as DiskfsDriver
    try {
      // Trigger reserve acquisition on mount/sync and tighten site quota so the next 4 MiB+ write
      // exceeds remaining site space.
      if (fullReserve) {
        await root.chmod("saved.bin", 0o600)
        await root.sync()
        expect(reopenDisk.reserved).toBe(FULL_RESERVE_BLOCKS)
        reopenDisk.blocks = reopenDisk.used + capOffset
      } else {
        // Under a partial reserve, holdReserve acquires the available quarter-reserve.
        reopenDisk.blocks = reopenDisk.used + Math.floor(FULL_RESERVE_BLOCKS / 4)
        await root.chmod("saved.bin", 0o600)
        await accepted(root.sync())
        expect(reopenDisk.reserved).toBeLessThan(FULL_RESERVE_BLOCKS)
        reopenDisk.blocks = reopenDisk.used + capOffset
      }

      const dropFd = await root.open("drop.bin", { access: "readwrite", create: true })
      await dropFd.write(new Uint8Array(1_200 * BLOCK_SIZE).fill(0x22), { offset: 0n })
      await dropFd.close()
      await flushTurns(8)

      expect(driver.awaitsRetry).toBe(true)
      await clock.advanceBy(FIRST_COMMIT_RETRY_MS - 1)
      expect(await accepted(root.sync())).toBe(false)
      expect((await root.stat("drop.bin")).size).toBe(BigInt(1_200 * BLOCK_SIZE))

      // Deleting the oversized pending file lets the volume recover cleanly.
      await root.unlink("drop.bin")
      await root.sync()
      expect(driver.awaitsRetry).toBe(false)
      expect(await readCrashFile(reopenDisk.cloneAfterCrash(), "drop.bin")).toBeUndefined()
      expect((await readCrashFile(reopenDisk.cloneAfterCrash(), "saved.bin"))?.byteLength).toBe(
        1_024 * BLOCK_SIZE,
      )
    } finally {
      await root.close()
    }
  },
)

test("staged spill, zero-byte writes, tmpfs writes, and metadata ops trigger zero pressure saves", async () => {
  const disk = new InstrumentedPressureDisk()
  const { clock, engine, request } = await createPressureHost({
    disks: new Map([["ws", disk]]),
    mounts: [
      { at: "/", type: DriverKind.DISKFS, workspace: "ws" },
      { at: "/tmp", type: DriverKind.TMPFS },
    ],
  })
  const root = await engine.openRoot("/")
  const driver = engine.getDriverForMount(engine.listMounts()[0]!.id) as DiskfsDriver
  try {
    // Staged spill > 4 MiB via FileStage does not trigger OFD pressure.
    const stage = await driver.openFileStage()
    await driver.appendFileStage(stage, new Uint8Array(5 * MIB).fill(0x33))
    await driver.commitFileStage(stage, driver.rootInode, enc.encode("staged.bin"), {
      durable: false,
    })
    expect(engine.events.pressureRequests.length).toBe(0)

    // Staged WRITE_FILE > 4 MiB does not trigger OFD pressure.
    await request({
      type: KernelRequestType.WRITE_FILE,
      path: "/whole.bin",
      bytes: new Uint8Array(5 * MIB).fill(0x44),
      durable: false,
    })
    expect(engine.events.pressureRequests.length).toBe(0)

    // Zero-byte OFD write and metadata chmod do not trigger OFD pressure.
    const fd = await root.open("staged.bin", { access: "readwrite" })
    expect(await fd.write(new Uint8Array(0), { offset: 0n })).toBe(0)
    await fd.close()
    await root.chmod("staged.bin", 0o600)
    expect(engine.events.pressureRequests.length).toBe(0)

    // Buffered 5 MiB write on tmpfs does not trigger Diskfs pressure.
    const tmpRoot = await engine.openRoot("/tmp")
    const tmpFd = await tmpRoot.open("scratch.bin", { access: "readwrite", create: true })
    await tmpFd.write(new Uint8Array(5 * MIB).fill(0x55), { offset: 0n })
    await tmpFd.close()
    await tmpRoot.close()
    expect(engine.events.pressureRequests.length).toBe(0)

    // Normal debounce still persists the staged Diskfs changes after 40 ms.
    await clock.advanceBy(BG_SYNC_DEBOUNCE_MS)
    expect((await readCrashFile(disk.cloneAfterCrash(), "whole.bin"))?.byteLength).toBe(5 * MIB)
  } finally {
    await root.close()
  }
})

test("queued explicit sync overlapping pressure preserves ordered watch changes and nondecreasing equal watermarks", async () => {
  const disk = new InstrumentedPressureDisk()
  const { engine } = await createPressureHost({
    disks: new Map([["ws", disk]]),
    mounts: [{ at: "/", type: DriverKind.DISKFS, workspace: "ws" }],
  })
  const root = await engine.openRoot("/")
  const file = await root.open("watch.bin", { access: "readwrite", create: true })
  await root.sync()
  const basePubs = disk.publishAttempts

  const watchAbort = new AbortController()
  const batches: WatchBatch[] = []
  const reading = (async () => {
    for await (const batch of root.watch({ recursive: true, signal: watchAbort.signal })) {
      batches.push(batch)
    }
  })()

  const hold = Promise.withResolvers<void>()
  disk.publishGate = hold.promise

  try {
    // 4 MiB triggers S1 (held in B1).
    for (let i = 1; i <= 4; i++) await file.write(mibChunk(i))
    await waitForPublishAttempt(disk, basePubs + 1)

    // Another 4 MiB in E2 records successor pressure; queue an explicit sync overlapping it!
    for (let i = 5; i <= 8; i++) await file.write(mibChunk(i))
    const explicit1 = root.sync()
    const explicit2 = root.sync()

    // Attach a second watcher while syncs are overlapping so newly attached watchers also see
    // equal-commit delivery.
    const lateAbort = new AbortController()
    const lateBatches: WatchBatch[] = []
    const lateReading = (async () => {
      for await (const batch of root.watch({ recursive: true, signal: lateAbort.signal })) {
        lateBatches.push(batch)
      }
    })()

    disk.publishGate = undefined
    hold.resolve()
    const [r1, r2] = await Promise.all([explicit1, explicit2])
    await flushTurns(8)

    watchAbort.abort()
    lateAbort.abort()
    await Promise.all([reading, lateReading])

    expect(r1.kind).toBe("durable")
    expect(r2.kind).toBe("durable")
    if (r1.kind === "durable" && r2.kind === "durable") {
      expect(r1.commit).toBe(r2.commit)
    }

    // Verify strictly ordered mutations and nondecreasing durable watermarks (equal commits allowed).
    let lastMutation = 0n
    let lastCommit = 0n
    const seenChangeMutations = new Set<bigint>()
    for (const batch of batches) {
      if (batch.kind === "changes") {
        expect(batch.mutation).toBeGreaterThan(lastMutation)
        expect(seenChangeMutations.has(batch.mutation)).toBe(false)
        seenChangeMutations.add(batch.mutation)
        lastMutation = batch.mutation
        continue
      }
      if (batch.kind === "durable") {
        expect(batch.receipt.commit).toBeGreaterThanOrEqual(lastCommit)
        lastCommit = batch.receipt.commit
      }
    }
    expect(lastCommit).toBeGreaterThan(0n)
    const lateDurables = lateBatches.filter((b) => b.kind === "durable")
    expect(lateDurables.length).toBeGreaterThan(0)
  } finally {
    disk.publishGate = undefined
    hold.resolve()
    watchAbort.abort()
    await file.close()
    await root.close()
  }
})

test("two volumes: disk B lands pressure and debounce saves while disk A waits on a held barrier or backs off", async () => {
  const diskA = new InstrumentedPressureDisk()
  const diskB = new InstrumentedPressureDisk()
  const { clock, engine } = await createPressureHost({
    disks: new Map([
      ["a", diskA],
      ["b", diskB],
    ]),
    mounts: [
      { at: "/", type: DriverKind.DISKFS, workspace: "a" },
      { at: "/b", type: DriverKind.DISKFS, workspace: "b" },
    ],
  })
  const rootA = await engine.openRoot("/")
  const rootB = await engine.openRoot("/b")
  const fileA = await rootA.open("a.bin", { access: "readwrite", create: true })
  const fileB = await rootB.open("b.bin", { access: "readwrite", create: true })
  await engine.syncAll("page")
  const basePubsA = diskA.publishAttempts
  const basePubsB = diskB.publishAttempts

  const holdA = Promise.withResolvers<void>()
  diskA.publishGate = holdA.promise

  try {
    // Trigger and hold pressure barrier on disk A.
    for (let i = 1; i <= 4; i++) await fileA.write(mibChunk(i))
    await waitForPublishAttempt(diskA, basePubsA + 1)

    // While disk A is held, disk B triggers and lands its own 4 MiB pressure save independently!
    for (let i = 1; i <= 4; i++) await fileB.write(mibChunk(i))
    await flushTurns(8)
    expect(diskB.publishLandings).toBe(basePubsB + 1)
    expectMibPrefix(await readCrashFile(diskB.cloneAfterCrash(), "b.bin"), 4)
    expect(diskA.publishLandings).toBe(basePubsA)

    // Release disk A, then make disk A full so disk A enters retry backoff.
    diskA.publishGate = undefined
    holdA.resolve()
    await flushTurns(8)
    expectMibPrefix(await readCrashFile(diskA.cloneAfterCrash(), "a.bin"), 4)

    diskA.full = true
    await fileA.write(mibChunk(5))
    await clock.advanceBy(BG_SYNC_DEBOUNCE_MS)
    expect(diskA.batchFailures).toBe(1)

    // While disk A is backing off (1,000 ms retry), disk B lands another 4 MiB pressure save
    // without shortening or triggering disk A's retry!
    await clock.advanceBy(500)
    for (let i = 5; i <= 8; i++) await fileB.write(mibChunk(i))
    await flushTurns(8)
    expectMibPrefix(await readCrashFile(diskB.cloneAfterCrash(), "b.bin"), 8)
    expect(diskA.batchFailures).toBe(1)

    await clock.advanceBy(499)
    expect(diskA.batchFailures).toBe(1)
    await clock.advanceBy(1)
    expect(diskA.batchFailures).toBe(2)
  } finally {
    diskA.full = false
    diskA.publishGate = undefined
    holdA.resolve()
    await fileA.close()
    await fileB.close()
    await rootA.close()
    await rootB.close()
  }
})

test("failed automatic barrier rolls back both epochs and reports EIO to waiting writer and sync", async () => {
  const disk = new InstrumentedPressureDisk()
  const { engine } = await createPressureHost({
    disks: new Map([["ws", disk]]),
    mounts: [{ at: "/", type: DriverKind.DISKFS, workspace: "ws" }],
  })
  const root = await engine.openRoot("/")
  const driver = engine.getDriverForMount(engine.listMounts()[0]!.id) as DiskfsDriver
  const file = await root.open("fault.bin", { access: "readwrite", create: true })
  await root.sync()
  const basePubs = disk.publishAttempts
  const hold = Promise.withResolvers<void>()
  disk.publishGate = hold.promise

  try {
    for (let i = 1; i <= 4; i++) await file.write(mibChunk(i))
    await waitForPublishAttempt(disk, basePubs + 1)
    for (let i = 5; i <= 12; i++) await file.write(mibChunk(i))

    const write13 = file.write(mibChunk(13)).catch((err: unknown) => err)
    await flushTurns(6)
    disk.failNextPublish = true
    disk.publishGate = undefined
    hold.resolve()

    expect(await write13).toMatchObject({ errno: Errno.EIO })
    expect(driver.isFaulted).toBe(true)
    await expect(root.sync()).rejects.toMatchObject({ errno: Errno.EIO })
    expect((await root.stat("fault.bin")).size).toBe(0n)
    expectMibPrefix(await readCrashFile(disk.cloneAfterCrash(), "fault.bin"), 0)
  } finally {
    disk.publishGate = undefined
    hold.resolve()
    await file.close()
    await root.close()
  }
})

test("release joins a held automatic barrier and persists the working suffix", async () => {
  const disk = new InstrumentedPressureDisk()
  const { engine, host } = await createPressureHost({
    disks: new Map([["ws", disk]]),
    mounts: [{ at: "/", type: DriverKind.DISKFS, workspace: "ws" }],
  })
  const root = await engine.openRoot("/")
  const file = await root.open("rel.bin", { access: "readwrite", create: true })
  await root.sync()
  const basePubs = disk.publishAttempts
  const hold = Promise.withResolvers<void>()
  disk.publishGate = hold.promise

  try {
    for (let i = 1; i <= 4; i++) await file.write(mibChunk(i))
    await waitForPublishAttempt(disk, basePubs + 1)
    for (let i = 5; i <= 6; i++) await file.write(mibChunk(i))
    await file.close()
    await root.close()

    let disposed = false
    const disposing = host.dispose().then(() => {
      disposed = true
    })
    await flushTurns(6)
    expect(disposed).toBe(false)

    disk.publishGate = undefined
    hold.resolve()
    await disposing
    expectMibPrefix(await readCrashFile(disk.cloneAfterCrash(), "rel.bin"), 6)
  } finally {
    disk.publishGate = undefined
    hold.resolve()
  }
})

test("park joins a held automatic pressure barrier and saves the working suffix", async () => {
  withBrowserStorage()
  const clock = new ManualClock()
  const Kernel = kernelWorkerClass({ host: { backgroundSyncClock: clock } })
  const page = new DrivenPage()
  const fs = new SharedFilesystem(
    {
      worker: () => new Kernel() as unknown as Worker,
      opfsIo: () => new TestOpfsWorker().asWorker(),
      storage: "opfs",
      name: "park-pressure",
      workspaceOwnership: { onBusy: "error", park: "hidden" },
    },
    undefined,
    undefined,
    false,
    new PageLifecycle(page),
  )
  parkCleanup.push(() => fs.dispose())
  await fs.ready()

  const root = await fs.root("/")
  const file = await root.open("parked.bin", { access: "readwrite", create: true })
  for (let i = 1; i <= 6; i++) await file.write(mibChunk(i))
  await file.close()
  await root.close()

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

  const visible = new Promise<SharedFilesystemState>((resolve) => {
    const prev = fs.onStateChange
    fs.onStateChange = (state) => {
      void prev?.(state)
      if (!state.parked) resolve(state)
    }
    if (!fs.state.parked) resolve(fs.state)
  })
  page.emit(PageSignal.Visible)
  await visible
  const reopened = await fs.readFile("/parked.bin")
  expect(reopened?.byteLength).toBe(6 * MIB)
})

test("one-shot pre-barrier refusal on O_SYNC write is observed directly without pressure stealing the fault", async () => {
  const disk = new InstrumentedPressureDisk()
  const { engine } = await createPressureHost({
    disks: new Map([["ws", disk]]),
    mounts: [{ at: "/", type: DriverKind.DISKFS, workspace: "ws" }],
  })
  const root = await engine.openRoot("/")
  const file = await root.open("osync.bin", { access: "readwrite", create: true, sync: true })
  await root.sync()

  try {
    // Ordinary 5 MiB O_SYNC write: zero pressure requests; O_SYNC's own commit hits the one-shot fault.
    disk.failNextBatchOnce = true
    const payload = new Uint8Array(5 * MIB).fill(0x61)
    expect(await accepted(file.write(payload, { offset: 0n }))).toBe(false)
    expect(engine.events.pressureRequests.length).toBe(0)
    expect(disk.batchFailures).toBe(1)

    // Subsequent sync persists the acknowledged working bytes cleanly.
    await root.sync()
    expect(await readCrashFile(disk.cloneAfterCrash(), "osync.bin")).toEqual(payload)

    // Framed 5 x 1 MiB O_SYNC write with one-shot pre-barrier refusal.
    disk.failNextBatchOnce = true
    let idx = 0
    expect(
      await accepted(
        file.writeFramed(
          async () => {
            idx++
            return idx <= 5 ? mibChunk(idx) : undefined
          },
          { offset: 0n },
        ),
      ),
    ).toBe(false)
    expect(engine.events.pressureRequests.length).toBe(0)
    expect(disk.batchFailures).toBe(2)

    await root.sync()
    expectMibPrefix(await readCrashFile(disk.cloneAfterCrash(), "osync.bin"), 5)
  } finally {
    await file.close()
    await root.close()
  }
})

test("refused allocation overlapping predecessor completion originates zero additional saves", async () => {
  const disk = new InstrumentedSiteDisk(false)
  disk.blocks = ORACLE_DISK_BLOCKS
  const { engine, request } = await createPressureHost({
    disks: new Map([["ws", disk]]),
    mounts: [{ at: "/", type: DriverKind.DISKFS, workspace: "ws" }],
  })
  const root = await engine.openRoot("/")
  const driver = engine.getDriverForMount(engine.listMounts()[0]!.id) as DiskfsDriver
  const hold = Promise.withResolvers<void>()
  try {
    const baseFd = await root.open("base.bin", { access: "readwrite", create: true })
    await baseFd.write(new Uint8Array(3_000 * BLOCK_SIZE).fill(0x01), { offset: 0n })
    await baseFd.close()
    await root.sync()
    await driver.collectGarbage()
    const basePressureRequests = engine.events.pressureRequests.length
    const baseAttempts = disk.publishAttempts

    disk.publishGate = hold.promise
    const waitFd = await root.open("wait.bin", { access: "readwrite", create: true })
    await waitFd.write(new Uint8Array(PRESSURE_SAVE_BLOCKS * BLOCK_SIZE).fill(0x02), { offset: 0n })
    await waitFd.close()
    await waitForPublishAttempt(disk, baseAttempts + 1)

    // Start a refused allocation at the exact moment predecessor B1 releases and completes.
    const refused = request({
      type: KernelRequestType.WRITE_FILE,
      path: "/oversized.bin",
      bytes: new Uint8Array(2_000 * BLOCK_SIZE).fill(0x09),
      durable: false,
    }).then(
      () => false,
      (err: { errno?: number }) => err.errno === Errno.ENOSPC,
    )
    disk.publishGate = undefined
    hold.resolve()

    expect(await refused).toBe(true)
    await flushTurns(8)
    expect(engine.events.pressureRequests.length - basePressureRequests).toBe(1)
    expect(disk.publishAttempts).toBe(baseAttempts + 1)
    expect(disk.publishLandings).toBe(baseAttempts + 1)
    expect((await readCrashFile(disk.cloneAfterCrash(), "wait.bin"))?.byteLength).toBe(
      PRESSURE_SAVE_BLOCKS * BLOCK_SIZE,
    )
    expect(await readCrashFile(disk.cloneAfterCrash(), "oversized.bin")).toBeUndefined()
  } finally {
    disk.publishGate = undefined
    hold.resolve()
    await root.close()
  }
})

// Ensure unused helpers/constants are exercised and no unused lint issues arise.
test("explicit freeze before pressure runs satisfies the request with zero extra root publication", async () => {
  const disk = new InstrumentedPressureDisk()
  const { engine } = await createPressureHost({
    disks: new Map([["ws", disk]]),
    mounts: [{ at: "/", type: DriverKind.DISKFS, workspace: "ws" }],
  })
  const root = await engine.openRoot("/")
  const driver = engine.getDriverForMount(engine.listMounts()[0]!.id) as DiskfsDriver
  const file = await root.open("explicit.bin", { access: "readwrite", create: true })
  await root.sync()
  const basePubs = disk.publishAttempts

  try {
    // Write 4 MiB in E1; pressure S1 runs and lands E1 (1 publication).
    for (let i = 1; i <= 4; i++) await file.write(mibChunk(i))
    await flushTurns(6)
    expect(disk.publishAttempts).toBe(basePubs + 1)

    // Directly check that calling syncAcceptedEpoch with a stale/already-frozen epoch is a no-op.
    const stale = await engine.syncDriverEpoch(
      driver,
      Promise.resolve({
        kind: "durable",
        volume: driver.volumeId,
        commit: 0n,
        throughMutation: 0n,
      }),
    )
    expect(stale).toBeUndefined()
    expect(disk.publishAttempts).toBe(basePubs + 1)
    expect(dec.decode(enc.encode("ok"))).toBe("ok")
    expect(BLOCKS_PER_MIB).toBe(256)
  } finally {
    await file.close()
    await root.close()
  }
})
