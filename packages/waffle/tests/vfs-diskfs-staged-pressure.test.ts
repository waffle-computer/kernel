import { afterEach, expect, setDefaultTimeout, test } from "bun:test"
import { encodeBytePath } from "../vfs/bytes.js"
import type { CowBTree } from "../vfs/diskfs/btree.js"
import {
  PRESSURE_SAVE_BLOCKS,
  PRESSURE_WAIT_BLOCKS,
  STAGE_RECLAIM_THRESHOLD_BLOCKS,
} from "../vfs/diskfs/commit/write-pressure.js"
import type { ExtentDisk, ExtentWriteBatchItem } from "../vfs/diskfs/disk.js"
import { NULL_PBN, packPbn } from "../vfs/diskfs/format.js"
import { DiskfsDriver } from "../vfs/diskfs/index.js"
import type { CachedDataBlock } from "../vfs/diskfs/read-helpers.js"
import type { DiskRevisions, PendingBlockStore } from "../vfs/diskfs/revision-pins.js"
import type { DiskfsRoots } from "../vfs/diskfs/root-record.js"
import type { FileStageHandle } from "../vfs/diskfs/stages.js"
import { VfsEngine } from "../vfs/engine.js"
import { Errno, type ErrnoCode, VfsErrnoError } from "../vfs/errno.js"
import { PublicRootedHandle } from "../vfs/public/handles.js"
import type { AcceptedWritePressure } from "../vfs/shared/engine-sync.js"
import {
  BLOCK_SIZE,
  DriverKind,
  MutationKind,
  ROOT_CALLER,
  StorageBackend,
  type WatchBatch,
} from "../vfs/types.js"
import { VfsWorkerHostClient } from "../vfs/worker/host-client.js"
import { writeWholeFile } from "../vfs/worker/host-file-io.js"
import { VfsKernelWorkerHost } from "../vfs/worker/kernel-worker.js"
import { KernelRequestType, type KernelWorkerRequest } from "../vfs/worker/protocol.js"
import {
  drain,
  enc,
  Gate,
  mounted,
  observe,
  PublicationDisk,
} from "./fixtures/diskfs-publication.js"
import { kernelWorkerClass } from "./fixtures/runtime-kernel-worker.js"
import { noRoom } from "./fixtures/site-disk.ts"
import { SUBPROCESS_TEST_MS } from "./subprocess-caps.ts"

setDefaultTimeout(SUBPROCESS_TEST_MS)

const dec = new TextDecoder()
const CHUNK_200_KIB = 50 * BLOCK_SIZE
const CHUNK_256_KIB = 64 * BLOCK_SIZE
const SMALL_BYTES = 100
const RECLAIM_TINY_ITERS = STAGE_RECLAIM_THRESHOLD_BLOCKS * 2
const RECLAIM_200K_ITERS = 36

interface DiskfsInternals {
  readonly btree: CowBTree
  readonly dataCache: Map<bigint, CachedDataBlock>
  readonly pendingBlocks: PendingBlockStore
  readonly activeStages: Map<bigint, FileStageHandle>
  readonly revisions: DiskRevisions
  readonly roots: DiskfsRoots
  readonly persistedStageCount: number
}

function internals(driver: DiskfsDriver): DiskfsInternals {
  return driver as unknown as DiskfsInternals
}

class ControlledStageDisk extends PublicationDisk {
  failReadPbn: bigint | undefined
  failReadError: VfsErrnoError | undefined
  failNextBatchOnce = false
  publishAttempts = 0
  publishLandings = 0

  override async read(...args: Parameters<PublicationDisk["read"]>): Promise<void> {
    const [address] = args
    if (this.failReadPbn !== undefined && packPbn(address) === this.failReadPbn) {
      this.failReadPbn = undefined
      throw this.failReadError ?? new VfsErrnoError(Errno.EIO, "transient stage read error")
    }
    return super.read(...args)
  }

  override async writeBatch(items: readonly ExtentWriteBatchItem[]): Promise<void> {
    if (this.failNextBatchOnce) {
      this.failNextBatchOnce = false
      throw noRoom()
    }
    await super.writeBatch(items)
  }

  override async publishRoot(...args: Parameters<PublicationDisk["publishRoot"]>): Promise<void> {
    this.publishAttempts++
    await super.publishRoot(...args)
    this.publishLandings++
  }
}

const openCleanup: Array<() => Promise<void>> = []

afterEach(async () => {
  for (const close of openCleanup.splice(0).toReversed()) {
    await close().catch(() => {})
  }
})

async function stageAndReplace(
  root: PublicRootedHandle,
  path: string,
  bytes: Uint8Array,
  operation: string,
  durability: "visible" | "durable",
  exclusive?: boolean,
) {
  const stage = await root.stageFile()
  if (bytes.byteLength > 0) await stage.write(bytes)
  await stage.finish()
  try {
    const publishOptions = exclusive
      ? { operation, durability, exclusive: true as const }
      : { operation, durability }
    return await root.replaceFile(path, stage, publishOptions)
  } catch (error) {
    await stage.abort().catch(() => {})
    throw error
  }
}

async function openMountedDisk(
  disk: ExtentDisk,
  options: { readonly nodeCacheLimit?: number; readonly dataCacheLimit?: number } = {},
) {
  const driver = await DiskfsDriver.open(disk, {
    formatIfEmpty: true,
    autoGc: false,
    ...options,
  })
  const engine = new VfsEngine()
  const base = await engine.mount({ at: "/", driver })
  const inner = await engine.openRoot("/")
  const root = new PublicRootedHandle(Symbol(), engine, inner, driver, new Map())
  const close = async () => {
    await root.close()
    await engine.unmount(base.id)
  }
  openCleanup.push(close)
  return { driver, engine, root, close }
}

async function createWorkerHostWithDisk(disk: ExtentDisk) {
  let engine!: VfsEngine
  const host = new VfsKernelWorkerHost(undefined, {
    createEngine: (tmpfsBudget) => {
      engine = new VfsEngine({ tmpfsBudget })
      return engine
    },
    lockDisk: async () => ({
      target: { backend: StorageBackend.MEMORY, create: true },
      unlockDisk: undefined,
    }),
    openDisk: async () => ({ disk, close: async () => await disk.close() }),
  })
  openCleanup.push(() => host.dispose())
  let nextId = 1
  const request = async (
    body: KernelWorkerRequest extends infer R
      ? R extends KernelWorkerRequest
        ? Omit<R, "id">
        : never
      : never,
  ): Promise<unknown> => {
    const { response } = await host.handleRequest({ ...body, id: nextId++ } as KernelWorkerRequest)
    if (!response.ok) {
      throw new VfsErrnoError(
        (response.errno as ErrnoCode | undefined) ?? Errno.EIO,
        response.message,
      )
    }
    return response.result
  }
  await request({
    type: KernelRequestType.INIT,
    config: {
      mounts: [{ at: "/", type: DriverKind.DISKFS, workspace: "ws" }],
    },
  })
  const driver = engine.getDriverForMount(engine.listMounts()[0]!.id) as DiskfsDriver
  const inner = await engine.openRoot("/")
  const root = new PublicRootedHandle(Symbol(), engine, inner, driver, new Map())
  openCleanup.push(() => root.close())
  return { host, engine, driver, root, request }
}

async function createProxyClientWithDisk(disk: ExtentDisk) {
  let engine!: VfsEngine
  const Kernel = kernelWorkerClass({
    host: {
      createEngine: (tmpfsBudget) => {
        engine = new VfsEngine({ tmpfsBudget })
        return engine
      },
      lockDisk: async () => ({
        target: { backend: StorageBackend.MEMORY, create: true },
        unlockDisk: undefined,
      }),
      openDisk: async () => ({ disk, close: async () => await disk.close() }),
    },
  })
  const worker = new Kernel()
  const client = await VfsWorkerHostClient.open(
    {
      mounts: [
        { at: "/", type: DriverKind.DISKFS, backend: StorageBackend.MEMORY, workspace: "proxy-ws" },
      ],
    },
    { worker: worker as unknown as Worker },
  )
  openCleanup.push(() => client.dispose())
  const driver = engine.getDriverForMount(engine.listMounts()[0]!.id) as DiskfsDriver
  return { client, engine, driver }
}

test("visible staged publications emit write pressure while durable, replayed, and refused ops emit none", async () => {
  const disk = new ControlledStageDisk()
  const { engine, driver, root } = await openMountedDisk(disk)
  const samples: Array<AcceptedWritePressure | undefined> = []
  const stop = engine.onDriverChange((_drv, _mayFree, pressure) => {
    samples.push(pressure)
  })
  try {
    const payload = new Uint8Array(CHUNK_200_KIB).fill(0x21)
    // 1. Visible replaceFile attaches writePressure.
    await stageAndReplace(root, "vis.bin", payload, "op-vis-1", "visible")
    expect(samples.at(-1)?.unfrozenBlocks).toBeGreaterThanOrEqual(50)

    // 2. Visible replaceContent attaches writePressure.
    const cStage = await root.stageFile()
    await cStage.write(new Uint8Array(CHUNK_200_KIB).fill(0x22))
    await cStage.finish()
    await root.replaceContent("vis.bin", cStage, {
      operation: "op-rc-1",
      durability: "visible",
    })
    expect(samples.at(-1)?.unfrozenBlocks).toBeGreaterThanOrEqual(100)

    // 3. Visible fillPending attaches writePressure.
    const pendingBytes = new Uint8Array(4 * BLOCK_SIZE).fill(0x23)
    const pendingHash = new Bun.CryptoHasher("sha256").update(pendingBytes).digest("hex")
    await root.createPending("pend.bin", {
      mode: 0o644,
      size: BigInt(pendingBytes.byteLength),
      sha256: pendingHash,
    })
    const pendingStat = await root.stat("pend.bin")
    const fStage = await root.stageFile()
    await fStage.write(pendingBytes)
    await fStage.finish()
    await root.fillPending(pendingStat, fStage, { durability: "visible" })
    expect(samples.at(-1)?.unfrozenBlocks).toBeGreaterThanOrEqual(104)

    // 4. Visible publishTree attaches writePressure.
    const treeStage = await root.stageTree()
    const tf = await treeStage.root.open("leaf.bin", { access: "write", create: true })
    await tf.write(new Uint8Array(10 * BLOCK_SIZE).fill(0x24))
    await tf.close()
    const sealed = await treeStage.seal()
    await root.publishTree("tree", sealed, {
      operation: "op-tree-1",
      exclusive: true,
      durability: "visible",
    })
    expect(samples.at(-1)?.unfrozenBlocks).toBeGreaterThanOrEqual(114)
    await sealed.release()

    // 5. Visible host writeWholeFile attaches writePressure.
    await root.mkdir("host")
    await root.chmod("host", 0o777)
    await writeWholeFile(engine, {
      id: 1,
      type: KernelRequestType.WRITE_FILE,
      path: "/host/h.bin",
      bytes: new Uint8Array(CHUNK_200_KIB).fill(0x25),
      durable: false,
    })
    expect(samples.at(-1)?.unfrozenBlocks).toBeGreaterThanOrEqual(164)

    // 6. Durable replaceFile attaches NO writePressure.
    const beforeDurable = samples.length
    await stageAndReplace(root, "dur.bin", payload, "op-dur-1", "durable")
    expect(samples.length).toBe(beforeDurable + 1)
    expect(samples.at(-1)).toBeUndefined()

    // 7. Replayed visible replaceFile emits zero mutation and zero writePressure.
    const beforeReplay = samples.length
    const replay = await stageAndReplace(root, "dur.bin", payload, "op-dur-1", "visible")
    expect(replay.durability).toBe("visible")
    expect(samples.length).toBe(beforeReplay)

    // 8. Refused exclusive replaceFile emits zero mutation and zero writePressure.
    const beforeRefused = samples.length
    await expect(
      stageAndReplace(root, "dur.bin", payload, "op-refused-1", "visible", true),
    ).rejects.toMatchObject({ errno: Errno.EEXIST })
    expect(samples.length).toBe(beforeRefused)
    expect(driver.isFaulted).toBe(false)
  } finally {
    stop()
  }
})

test("manual-sync direct session without pressure listener never stalls on barrier past 8 MiB", async () => {
  const disk = new ControlledStageDisk()
  const { driver, root } = await openMountedDisk(disk)
  await stageAndReplace(root, "seed.bin", enc.encode("seed"), "seed-manual", "visible")
  const gate = disk.holdRoot()
  const syncing = driver.sync(0n)
  await gate.entered.promise
  try {
    // Accumulate > 8 MiB unfrozen blocks in E2 with NO onDriverChange listener attached.
    const chunk = new Uint8Array(CHUNK_200_KIB).fill(0x41)
    for (let i = 0; i < 42; i++) {
      await stageAndReplace(root, `f-${i}.bin`, chunk, `op-manual-${i}`, "visible")
    }
    expect(internals(driver).pendingBlocks.unfrozenCount).toBeGreaterThanOrEqual(
      PRESSURE_WAIT_BLOCKS,
    )
    const next = observe(
      stageAndReplace(root, "past-8m.bin", enc.encode("still-progresses"), "op-past", "visible"),
    )
    await drain()
    expect(next.done()).toBe(true)
    await next.work
    gate.release.resolve()
    await syncing
  } finally {
    disk.resume()
  }
})

test("predecessor barrier faulting during async hasPendingReceipt lookup rolls back without applying mutation", async () => {
  const disk = new ControlledStageDisk()
  const { engine, driver, root } = await openMountedDisk(disk, { nodeCacheLimit: 1 })
  const watchAbort = new AbortController()
  const watchBatches: WatchBatch[] = []
  const watching = (async () => {
    for await (const batch of root.watch({ signal: watchAbort.signal })) watchBatches.push(batch)
  })()
  let pressureCount = 0
  const stopPressure = engine.onDriverChange((_drv, _mayFree, pressure) => {
    if (pressure) pressureCount++
  })

  try {
    await stageAndReplace(root, "committed.txt", enc.encode("keep"), "op-committed", "durable")
    const receiptsRootPbn = internals(driver).roots.receipts.pbn

    // Start dirty write + held barrier B1.
    await root.symlink("committed.txt", "pending-b1")
    const barrierGate = disk.holdRoot()
    const syncErr = driver.sync(0n).then(
      () => undefined,
      (err: unknown) => err,
    )
    await barrierGate.entered.promise

    const stage = await root.stageFile()
    await stage.write(enc.encode("should-not-apply"))
    await stage.finish()

    // Hold the disk read for `roots.receipts` inside `admitPublication` -> `hasPendingReceipt`.
    const readGate = new Gate()
    let holdReceiptsRead = true
    const origRead = disk.read.bind(disk)
    disk.read = async (addr, out) => {
      if (holdReceiptsRead && packPbn(addr) === receiptsRootPbn) {
        holdReceiptsRead = false
        await readGate.wait()
      }
      return origRead(addr, out)
    }
    internals(driver).btree.clearCache()
    internals(driver).dataCache.clear()

    const watchesBefore = watchBatches.length
    const pressureBefore = pressureCount
    const pubErr = root
      .replaceFile("overlap.txt", stage, { operation: "op-overlap-new", durability: "visible" })
      .then(
        () => undefined,
        (err: unknown) => err,
      )
    await readGate.entered.promise

    // Fail B1 while `hasPendingReceipt` is awaiting disk read, then let the read SUCCEED.
    barrierGate.release.reject(new VfsErrnoError(Errno.EIO, "barrier failed during receipt lookup"))
    await Promise.resolve()
    await Promise.resolve()
    readGate.release.resolve()

    expect(await pubErr).toMatchObject({ errno: Errno.EIO })
    expect(await syncErr).toMatchObject({ errno: Errno.EIO })
    expect(driver.isFaulted).toBe(true)
    expect(watchBatches.length).toBe(watchesBefore)
    expect(pressureCount).toBe(pressureBefore)
    await expect(root.stat("overlap.txt")).rejects.toMatchObject({ errno: Errno.ENOENT })
    await expect(root.stat("pending-b1")).rejects.toMatchObject({ errno: Errno.ENOENT })
    expect(dec.decode((await root.readFile("committed.txt")).bytes)).toBe("keep")
  } finally {
    disk.resume()
    watchAbort.abort()
    await watching
    stopPressure()
  }
})

test("two competing freezes settle in turn on re-entry without throwing a second BusyPublication (receipt & pressure)", async () => {
  // Part A: Pending-receipt wait yields on B1 (mayYield: true), then settles B2 in turn (mayYield: false).
  {
    const disk = new ControlledStageDisk()
    const { driver, root } = await openMountedDisk(disk)
    const body = enc.encode("once")

    await root.mkdir("in-b1")
    const b1 = disk.holdRoot()
    const b2 = disk.holdRoot()
    const sync1 = driver.sync(0n)
    await b1.entered.promise

    // Write "op-dup" in E2 (overlapping B1), so "op-dup" is pending in `roots.receipts` and
    // NOT in B1 or `committed.roots.receipts`.
    await stageAndReplace(root, "dup.txt", body, "op-dup", "visible")

    // Visible retry of "op-dup" sees pending receipt while B1 is held -> yields on B1 (`mayYield: true`).
    const retryStage = await root.stageFile()
    await retryStage.write(body)
    await retryStage.finish()
    const retry = observe(
      root.replaceFile("dup.txt", retryStage, { operation: "op-dup", durability: "visible" }),
    )
    await drain()
    expect(retry.done()).toBe(false)

    // Queue competing sync B2 that freezes E2 (containing "op-dup") as soon as B1 lands.
    const sync2 = driver.sync(0n)

    b1.release.resolve()
    await b2.entered.promise
    await sync1
    await drain()
    // Re-entry ran with `mayYield: false`, hit B2 while "op-dup" is still uncommitted, and settles
    // B2 in turn rather than throwing a second uncaught BusyPublication!
    expect(retry.done()).toBe(false)

    b2.release.resolve()
    await sync2
    const replayed = await retry.work
    expect(replayed.durability).toBe("visible")
    expect(dec.decode((await root.readFile("dup.txt")).bytes)).toBe("once")
  }

  // Part B: Pressure wait yields on B1 (mayYield: true), then settles B2 in turn (mayYield: false).
  {
    const disk = new ControlledStageDisk()
    const driver = await DiskfsDriver.open(disk, { formatIfEmpty: true, autoGc: false })
    let walkAttempts = 0
    const secondWalk = new Gate()
    class GatedReentryEngine extends VfsEngine {
      override runRootedPublish<T>(
        rooted: Parameters<VfsEngine["runRootedPublish"]>[0],
        path: Parameters<VfsEngine["runRootedPublish"]>[1],
        options: Parameters<VfsEngine["runRootedPublish"]>[2],
        fn: Parameters<VfsEngine["runRootedPublish"]>[3],
      ): Promise<T> {
        const gatedPath = async () => {
          walkAttempts++
          if (walkAttempts === 2) await secondWalk.wait()
          return typeof path === "function" ? path() : encodeBytePath(path)
        }
        return super.runRootedPublish(rooted, gatedPath, options, fn) as Promise<T>
      }
    }
    const engine = new GatedReentryEngine()
    const base = await engine.mount({ at: "/", driver })
    const inner = await engine.openRoot("/")
    const root = new PublicRootedHandle(Symbol(), engine, inner, driver, new Map())
    openCleanup.push(async () => {
      await root.close()
      await engine.unmount(base.id)
    })
    const stopPressure = engine.onDriverChange(() => {})
    try {
      await root.mkdir("p")
      const fill2 = await engine.openPath("/fill2", { access: "write", create: true })
      const fill2Ino = (await fill2.stat()).ino
      await fill2.close()
      const b1 = disk.holdRoot()
      const b2 = disk.holdRoot()
      const sync1 = driver.sync(0n)
      await b1.entered.promise

      // Fill E2 to >= PRESSURE_WAIT_BLOCKS so visible replaceFile yields on B1.
      const fillFd = await engine.openPath("/fill1", { access: "write", create: true })
      await fillFd.write(new Uint8Array(PRESSURE_WAIT_BLOCKS * BLOCK_SIZE).fill(0x11))
      await fillFd.close()

      const stage = await root.stageFile()
      await stage.write(enc.encode("pressure-reentry"))
      await stage.finish()
      const pub = observe(
        root.replaceFile("p/out.txt", stage, { operation: "op-p-reentry", durability: "visible" }),
      )
      await drain()
      expect(pub.done()).toBe(false)

      // Release B1 so re-entry starts and pauses at secondWalk before entering admitPublication.
      b1.release.resolve()
      await sync1
      await secondWalk.entered.promise

      // Write directly on `driver` (off `mutationChain`) so sync2 freezes B2, then fill E3 past
      // PRESSURE_WAIT_BLOCKS BEFORE releasing the second path walk.
      await driver.apply(ROOT_CALLER, {
        kind: MutationKind.WRITE,
        inode: fill2Ino,
        offset: 0n,
        bytes: enc.encode("b2"),
        append: false,
      })
      const sync2 = driver.sync(0n)
      await b2.entered.promise
      await driver.apply(ROOT_CALLER, {
        kind: MutationKind.WRITE,
        inode: fill2Ino,
        offset: 0n,
        bytes: new Uint8Array(PRESSURE_WAIT_BLOCKS * BLOCK_SIZE).fill(0x22),
        append: false,
      })
      expect(internals(driver).pendingBlocks.unfrozenCount).toBeGreaterThanOrEqual(
        PRESSURE_WAIT_BLOCKS,
      )

      // Re-entry now enters admitPublication with mayYield === false and >= PRESSURE_WAIT_BLOCKS,
      // so it must settle B2 in turn (staying pending until B2 lands) rather than throwing BusyPublication.
      secondWalk.release.resolve()
      await drain()
      expect(pub.done()).toBe(false)

      b2.release.resolve()
      await sync2
      const result = await pub.work
      expect(walkAttempts).toBe(2)
      expect(result.durability).toBe("visible")
      expect(dec.decode((await root.readFile("p/out.txt")).bytes)).toBe("pressure-reentry")
    } finally {
      secondWalk.release.resolve()
      disk.resume()
      stopPressure()
    }
  }
})

test.each([
  { label: "at admission handoff (10 turns)", turns: 10 },
  { label: "during operation lookup (11 turns)", turns: 11 },
])(
  "predecessor barrier fault $label returns EIO instead of stale EEXIST on exclusive replaceFile",
  async ({ turns }) => {
    await using env = await mounted()
    const { disk, driver, root } = env
    await stageAndReplace(root, "dup.txt", enc.encode("uncommitted"), "op-seed", "visible")

    const barrier = disk.holdRoot()
    const syncing = observe(driver.sync(0n))
    await barrier.entered.promise

    const stage = await root.stageFile()
    await stage.write(enc.encode("second"))
    await stage.finish()

    const pub = observe(
      root.replaceFile("dup.txt", stage, {
        operation: "op-fresh-exclusive",
        exclusive: true,
        durability: "visible",
      }),
    )
    for (let i = 0; i < turns; i++) await Promise.resolve()
    barrier.release.reject(new VfsErrnoError(Errno.EIO, "root barrier failed"))

    await expect(pub.work).rejects.toMatchObject({ errno: Errno.EIO })
    await expect(syncing.work).rejects.toMatchObject({ errno: Errno.EIO })
    await expect(root.stat("dup.txt")).rejects.toMatchObject({ errno: Errno.ENOENT })
    await stage.abort().catch(() => {})
  },
)

test("reopened volume verifies successor receipt commitSequence across overlapping visible publications", async () => {
  const disk = new ControlledStageDisk()
  const { driver, root } = await openMountedDisk(disk)
  await stageAndReplace(root, "base.txt", enc.encode("v0"), "op-base", "durable")
  const commitBefore = driver.currentCommitSequence

  // Start dirty write + held barrier B1 (will land at commitBefore + 1n).
  await root.mkdir("dir-b1")
  const b1 = disk.holdRoot()
  const sync1 = driver.sync(0n)
  await b1.entered.promise

  try {
    // Overlap B1 with visible replaceFile, replaceContent, replaceSymlink, and publishTree.
    await stageAndReplace(root, "f1.txt", enc.encode("hello"), "op-rf", "visible")

    const rcStage = await root.stageFile()
    await rcStage.write(enc.encode("v1"))
    await rcStage.finish()
    await root.replaceContent("base.txt", rcStage, { operation: "op-rc", durability: "visible" })

    await root.replaceSymlink("sym", "f1.txt", { operation: "op-sym", durability: "visible" })

    const tree = await root.stageTree()
    await tree.root.mkdir("nested")
    const sealed = await tree.seal()
    await root.publishTree("pubtree", sealed, {
      operation: "op-tree",
      exclusive: true,
      durability: "visible",
    })
    await sealed.release()

    b1.release.resolve()
    const r1 = await sync1
    expect(r1.commit).toBe(commitBefore + 1n)

    const r2 = await root.sync()
    expect(r2.kind).toBe("durable")
    const expectedCommit = commitBefore + 2n
    if (r2.kind === "durable") expect(r2.commit).toBe(expectedCommit)

    const reopened = await openMountedDisk(disk.cloneAfterCrash())
    for (const op of ["op-rf", "op-rc", "op-sym", "op-tree"]) {
      const rec = await reopened.root.reconcile(op)
      expect(rec.status).toBe("committed")
      if (rec.status === "committed") {
        expect(rec.receipt.commit).toBe(expectedCommit)
      }
    }
  } finally {
    disk.resume()
  }
})

test("consecutive held barriers at fixed 8-file concurrency plateau near two epochs (~16 MiB) + overshoot", async () => {
  const disk = new ControlledStageDisk()
  const { driver, root } = await createWorkerHostWithDisk(disk)
  const fileCount = 120 // 120 * 200 KiB = 24 MiB = 6,000 data blocks
  const concurrency = 8
  const dataBlocksPerFile = CHUNK_200_KIB / BLOCK_SIZE // 50

  let maxPendingBlocks = 0
  let maxUnfrozenBlocks = 0
  let maxFrozenBlocks = 0
  let maxActiveStages = 0
  let maxInFlightBarriers = 0
  let observedMultiEpoch = false

  const sampleMemory = () => {
    const state = internals(driver)
    const total = state.pendingBlocks.size
    const unfrozen = state.pendingBlocks.unfrozenCount
    const frozen = total - unfrozen
    if (total > maxPendingBlocks) maxPendingBlocks = total
    if (unfrozen > maxUnfrozenBlocks) maxUnfrozenBlocks = unfrozen
    if (frozen > maxFrozenBlocks) maxFrozenBlocks = frozen
    if (state.activeStages.size > maxActiveStages) maxActiveStages = state.activeStages.size
    const inFlight = disk.publishAttempts - disk.publishLandings
    if (inFlight > maxInFlightBarriers) maxInFlightBarriers = inFlight
    if (frozen > 0 && unfrozen > 0) observedMultiEpoch = true
    expect(state.revisions.pinned.size).toBe(0)
  }

  // Intercept every pressure barrier, hold until the working epoch reaches pressure wait (or all
  // files finish), sample memory counters across transitions, then release.
  const origPublish = disk.publishRoot.bind(disk)
  disk.publishRoot = async (...args) => {
    sampleMemory()
    await new Promise<void>((resolve) => setTimeout(resolve, 4))
    sampleMemory()
    await origPublish(...args)
    sampleMemory()
  }

  let nextIdx = 0
  const worker = async () => {
    while (true) {
      const idx = nextIdx++
      if (idx >= fileCount) return
      const payload = new Uint8Array(CHUNK_200_KIB).fill((idx % 251) + 1)
      await stageAndReplace(root, `batch-${idx}.bin`, payload, `op-batch-${idx}`, "visible")
      sampleMemory()
    }
  }

  await Promise.all(Array.from({ length: concurrency }, () => worker()))
  expect(disk.publishAttempts).toBeGreaterThanOrEqual(2)
  expect(observedMultiEpoch).toBe(true)
  expect(maxInFlightBarriers).toBeLessThanOrEqual(1)
  expect(maxActiveStages).toBeLessThanOrEqual(concurrency)
  // Two full epochs (~4,096 blocks = 16 MiB) plus 8 concurrent 50-block stages + metadata headroom,
  // strictly bounded far below the 6,000+ total data blocks written!
  const twoEpochCeiling = PRESSURE_WAIT_BLOCKS * 2 + concurrency * dataBlocksPerFile + 256
  expect(maxPendingBlocks).toBeLessThanOrEqual(twoEpochCeiling)
  expect(maxUnfrozenBlocks).toBeLessThanOrEqual(
    PRESSURE_WAIT_BLOCKS + concurrency * dataBlocksPerFile + 128,
  )

  disk.publishRoot = origPublish
  await root.sync()
  // Drain any background GC commit scheduled at the tail of the landed sync.
  await drain()
  await root.sync()
  expect(internals(driver).pendingBlocks.size).toBe(0)
  expect(internals(driver).activeStages.size).toBe(0)

  const reopened = await openMountedDisk(disk.cloneAfterCrash())
  expect((await reopened.root.readFile("batch-0.bin")).bytes[0]).toBe(1)
  expect((await reopened.root.readFile(`batch-${fileCount - 1}.bin`)).bytes[0]).toBe(
    ((fileCount - 1) % 251) + 1,
  )
})

test.each([
  { label: "0 B empty (1-file)", byteLength: 0, iterations: RECLAIM_TINY_ITERS, concurrency: 1 },
  { label: "0 B empty (8-file)", byteLength: 0, iterations: RECLAIM_TINY_ITERS, concurrency: 8 },
  {
    label: "100 B sub-page (1-file)",
    byteLength: SMALL_BYTES,
    iterations: RECLAIM_TINY_ITERS,
    concurrency: 1,
  },
  {
    label: "100 B sub-page (8-file)",
    byteLength: SMALL_BYTES,
    iterations: RECLAIM_TINY_ITERS,
    concurrency: 8,
  },
  {
    label: "200 KiB multi-block (1-file)",
    byteLength: CHUNK_200_KIB,
    iterations: RECLAIM_200K_ITERS,
    concurrency: 1,
  },
  {
    label: "200 KiB multi-block (8-file)",
    byteLength: CHUNK_200_KIB,
    iterations: RECLAIM_200K_ITERS,
    concurrency: 8,
  },
])(
  "repeated EEXIST + abortFileStage and replay loops ($label) reclaim data + metadata leaves with frozen barrier, live pin, zero saves, and PBN reuse",
  async ({ byteLength, iterations, concurrency }) => {
    const disk = new ControlledStageDisk()
    const { driver, root } = await openMountedDisk(disk)

    // Seed a multi-block file to pin AND committed replay targets (replaceFile + replaceContent).
    const pinnedPayload = new Uint8Array(4 * BLOCK_SIZE).fill(0x7a)
    await stageAndReplace(root, "pinned.bin", pinnedPayload, "op-pinned", "durable")
    const replayPayload = new Uint8Array(byteLength).fill(0x5c)
    await stageAndReplace(root, "existing.bin", replayPayload, "op-replay-target", "durable")
    await stageAndReplace(root, "rc-target.bin", enc.encode("seed"), "op-rc-seed", "durable")
    const rcSeedStage = await root.stageFile()
    if (byteLength > 0) await rcSeedStage.write(replayPayload)
    await rcSeedStage.finish()
    await root.replaceContent("rc-target.bin", rcSeedStage, {
      operation: "op-rc-replay-target",
      durability: "durable",
    })

    // Open a live block-backed PinnedDiskRevision BEFORE the loop.
    const pin = await root.openRevision("pinned.bin")
    // Start a frozen predecessor barrier B1 held in flight during the entire loop.
    await root.mkdir("frozen-dir")
    const barrier = disk.holdRoot()
    const syncing = driver.sync(0n)
    await barrier.entered.promise

    try {
      const pubsBefore = disk.publishCount
      const allocStart = driver.currentAllocatedBlocks
      expect(driver.awaitsRetry).toBe(false)

      const runConcurrent = async (total: number, step: (index: number) => Promise<void>) => {
        let next = 0
        const worker = async () => {
          while (true) {
            const index = next++
            if (index >= total) return
            await step(index)
          }
        }
        await Promise.all(Array.from({ length: concurrency }, () => worker()))
      }

      // 1. EEXIST + abortFileStage loop.
      await runConcurrent(iterations, async (i) => {
        const stage = await root.stageFile()
        if (byteLength > 0) await stage.write(replayPayload)
        await stage.finish()
        await expect(
          root.replaceFile("existing.bin", stage, {
            operation: `op-eexist-${i}`,
            exclusive: true,
            durability: "visible",
          }),
        ).rejects.toMatchObject({ errno: Errno.EEXIST })
        await stage.abort()
      })
      const allocAfterAborts = driver.currentAllocatedBlocks

      // 2. Idempotent replay loops (both replaceFile and replaceContent against committed opIds).
      const replayHalf = Math.ceil(iterations / 2)
      await runConcurrent(replayHalf, async () => {
        await stageAndReplace(root, "existing.bin", replayPayload, "op-replay-target", "visible")
      })
      await runConcurrent(replayHalf, async () => {
        const rcStage = await root.stageFile()
        if (byteLength > 0) await rcStage.write(replayPayload)
        await rcStage.finish()
        await root.replaceContent("rc-target.bin", rcStage, {
          operation: "op-rc-replay-target",
          durability: "visible",
        })
      })

      const state = internals(driver)
      expect(disk.publishCount).toBe(pubsBefore)
      expect(driver.awaitsRetry).toBe(false)
      expect(state.activeStages.size).toBe(0)
      // Resident unfrozen blocks stayed bounded well below linear accumulation.
      expect(state.pendingBlocks.unfrozenCount).toBeLessThan(PRESSURE_SAVE_BLOCKS)
      // Allocator PBN reuse: second half of discards reuses freed PBNs with bounded growth!
      const totalDiscardedPages = BigInt(2 * iterations * (Math.floor(byteLength / BLOCK_SIZE) + 1))
      const allocatedGrowth = driver.currentAllocatedBlocks - allocStart
      expect(allocatedGrowth).toBeLessThan(totalDiscardedPages)
      expect(driver.currentAllocatedBlocks - allocAfterAborts).toBeLessThanOrEqual(
        BigInt(STAGE_RECLAIM_THRESHOLD_BLOCKS),
      )

      // Live PinnedDiskRevision stayed valid and byte-identical throughout.
      const readPin = new Uint8Array(pinnedPayload.byteLength)
      expect(await pin.read(readPin, 0n)).toBe(pinnedPayload.byteLength)
      expect(readPin).toEqual(pinnedPayload)

      // Frozen predecessor barrier lands cleanly afterward.
      barrier.release.resolve()
      await syncing
      await root.sync()
      const reopened = await openMountedDisk(disk.cloneAfterCrash())
      expect((await reopened.root.readFile("pinned.bin")).bytes).toEqual(pinnedPayload)
      expect((await reopened.root.stat("frozen-dir")).kind).toBe("directory")
    } finally {
      disk.resume()
      await pin.close()
    }
  },
)

test("discarded stage blocks captured by a live PinnedDiskRevision are withheld until the pin closes", async () => {
  const disk = new ControlledStageDisk()
  const { driver, root } = await openMountedDisk(disk)
  const pinnedPayload = new Uint8Array(2 * BLOCK_SIZE).fill(0x3b)
  await stageAndReplace(root, "pinned.bin", pinnedPayload, "op-pin-seed", "visible")

  // Create a 200 KiB stage BEFORE opening the pin, so the pin's CoW snapshot captures its blocks!
  const capturedStage = await root.stageFile()
  await capturedStage.write(new Uint8Array(CHUNK_200_KIB).fill(0x6e))
  await capturedStage.finish()

  const pin = await root.openRevision("pinned.bin")
  try {
    const state = internals(driver)
    expect(state.revisions.pinned.size).toBe(1)
    const allocBeforeAbort = driver.currentAllocatedBlocks
    await capturedStage.abort()

    // Trigger reclamation via 6 additional 200 KiB stage aborts (> STAGE_RECLAIM_THRESHOLD_BLOCKS).
    for (let i = 0; i < 6; i++) {
      const s = await root.stageFile()
      await s.write(new Uint8Array(CHUNK_200_KIB).fill(0x70 + i))
      await s.abort()
    }

    // Pinned revision remains intact and readable; its captured blocks stayed withheld (not reused).
    const readBack = new Uint8Array(pinnedPayload.byteLength)
    expect(await pin.read(readBack, 0n)).toBe(pinnedPayload.byteLength)
    expect(readBack).toEqual(pinnedPayload)
    expect(driver.currentAllocatedBlocks).toBeGreaterThanOrEqual(allocBeforeAbort)
  } finally {
    await pin.close()
  }

  // Once the pin closes, the next reclamation releases the previously withheld PBNs back to allocator.
  const freeBefore = driver.freeBlockCount
  const allocAfterPin = driver.currentAllocatedBlocks
  for (let i = 0; i < 6; i++) {
    const s = await root.stageFile()
    await s.write(new Uint8Array(CHUNK_200_KIB).fill(0x80 + i))
    await s.abort()
  }
  const reusableAfter =
    driver.freeBlockCount > freeBefore || driver.currentAllocatedBlocks < allocAfterPin
  expect(reusableAfter).toBe(true)
})

interface StageAbortRoot {
  stageFile(): Promise<{
    write(bytes: Uint8Array): Promise<unknown>
    abort(): Promise<void>
  }>
  mkdir(path: string): Promise<unknown>
  sync(): Promise<unknown>
}

async function assertStageAbortDeleteFailure(options: {
  readonly disk: ControlledStageDisk
  readonly driver: DiskfsDriver
  readonly root: StageAbortRoot
  readonly payloadByte: number
  readonly dirtyDir: string
  readonly afterDir: string
  readonly checkPreSyncCrash?: boolean
}) {
  const { disk, driver, root, payloadByte, dirtyDir, afterDir, checkPreSyncCrash } = options
  const stage = await root.stageFile()
  await stage.write(new Uint8Array(2 * BLOCK_SIZE).fill(payloadByte))
  await root.sync()

  await root.mkdir(dirtyDir)
  const pubsBefore = disk.publishCount
  const stagesRootPbn = internals(driver).roots.stages.pbn
  internals(driver).btree.clearCache()
  internals(driver).dataCache.clear()
  disk.failReadPbn = stagesRootPbn

  await expect(stage.abort()).rejects.toMatchObject({ errno: Errno.EIO })
  expect(disk.failReadPbn).toBeUndefined()
  expect(driver.isFaulted).toBe(false)
  expect(internals(driver).activeStages.size).toBe(0)
  expect(internals(driver).persistedStageCount).toBe(1)
  expect(disk.publishCount).toBe(pubsBefore)
  if (checkPreSyncCrash) {
    const crashBeforeSync = await openMountedDisk(disk.cloneAfterCrash())
    await expect(crashBeforeSync.root.stat(dirtyDir)).rejects.toMatchObject({
      errno: Errno.ENOENT,
    })
  }

  await root.mkdir(afterDir)
  await root.sync()
  const reopened = await openMountedDisk(disk.cloneAfterCrash())
  expect(internals(reopened.driver).persistedStageCount).toBe(0)
  expect(internals(reopened.driver).roots.stages.pbn).toBe(NULL_PBN)
  expect((await reopened.root.stat(dirtyDir)).kind).toBe("directory")
  expect((await reopened.root.stat(afterDir)).kind).toBe("directory")
}

test("injected deleteStageRecord failure surfaces on direct stage.abort(), releases activeStages, preserves persistedStageCount, and recovers on reopen", async () => {
  const disk = new ControlledStageDisk()
  const { driver, root } = await openMountedDisk(disk)
  await assertStageAbortDeleteFailure({
    disk,
    driver,
    root,
    payloadByte: 0xaa,
    dirtyDir: "unrelated-dirty",
    afterDir: "after-abort-err",
    checkPreSyncCrash: true,
  })
})

test("injected deleteStageRecord failure surfaces on Worker-proxy stage.abort(), releases activeStages, preserves persistedStageCount, and recovers on reopen", async () => {
  const disk = new ControlledStageDisk()
  const { client, driver } = await createProxyClientWithDisk(disk)
  const root = await client.root("/")
  try {
    await assertStageAbortDeleteFailure({
      disk,
      driver,
      root,
      payloadByte: 0xbb,
      dirtyDir: "proxy-dirty",
      afterDir: "proxy-after",
    })
  } finally {
    await root.close()
  }
})

test("injected deleteStageRecord failure during internal host writeWholeFile cleanup preserves primary EEXIST error, releases activeStages, and recovers on reopen", async () => {
  const disk = new ControlledStageDisk()
  const { engine, driver, root } = await openMountedDisk(disk)
  await root.mkdir("out")
  await root.chmod("out", 0o777)
  await stageAndReplace(root, "out/taken", enc.encode("original"), "op-taken", "durable")
  await root.mkdir("unrelated-host-dirty")

  const pubsBefore = disk.publishCount
  // The 256 KiB stage spills its blocks + `roots.stages` leaf to disk during appendFileStage;
  // when EEXIST triggers internal `abortFileStage`, evict caches and fail reading `roots.stages.pbn`.
  const origAbort = driver.abortFileStage.bind(driver)
  let abortCalls = 0
  driver.abortFileStage = (stage) => {
    abortCalls++
    internals(driver).btree.clearCache()
    internals(driver).dataCache.clear()
    disk.failReadPbn = internals(driver).roots.stages.pbn
    return origAbort(stage)
  }

  await expect(
    writeWholeFile(engine, {
      id: 1,
      type: KernelRequestType.WRITE_FILE,
      path: "/out/taken",
      bytes: new Uint8Array(CHUNK_256_KIB).fill(0xcc),
      exclusive: true,
      durable: false,
    }),
  ).rejects.toMatchObject({ errno: Errno.EEXIST })

  expect(abortCalls).toBe(1)
  expect(disk.failReadPbn).toBeUndefined()
  expect(driver.isFaulted).toBe(false)
  expect(internals(driver).activeStages.size).toBe(0)
  expect(internals(driver).persistedStageCount).toBe(1)
  expect(disk.publishCount).toBe(pubsBefore)
  expect(dec.decode((await root.readFile("out/taken")).bytes)).toBe("original")

  // Subsequent writes succeed, and reopening after sync sweeps the abandoned stage record.
  await writeWholeFile(engine, {
    id: 2,
    type: KernelRequestType.WRITE_FILE,
    path: "/out/ok",
    bytes: enc.encode("after-host-cleanup"),
    durable: false,
  })
  await root.sync()
  const reopened = await openMountedDisk(disk.cloneAfterCrash())
  expect(internals(reopened.driver).persistedStageCount).toBe(0)
  expect(internals(reopened.driver).roots.stages.pbn).toBe(NULL_PBN)
  expect(dec.decode((await reopened.root.readFile("out/ok")).bytes)).toBe("after-host-cleanup")
  expect((await reopened.root.stat("unrelated-host-dirty")).kind).toBe("directory")
})

test("retryable pre-barrier ENOSPC sync refusal retains earlier staged dirty writes and succeeds on retry", async () => {
  const disk = new ControlledStageDisk()
  const { engine, driver, root } = await openMountedDisk(disk)
  await root.mkdir("staged")
  await root.chmod("staged", 0o777)

  const fileA = new Uint8Array(CHUNK_200_KIB).fill(0x91)
  const fileB = new Uint8Array(8 * BLOCK_SIZE).fill(0x92)
  await stageAndReplace(root, "staged/a.bin", fileA, "op-retry-a", "visible")
  await writeWholeFile(engine, {
    id: 1,
    type: KernelRequestType.WRITE_FILE,
    path: "/staged/b.bin",
    bytes: fileB,
    durable: false,
  })
  const pendingBeforeRefusal = internals(driver).pendingBlocks.size
  expect(pendingBeforeRefusal).toBeGreaterThan(50)

  // Inject retryable pre-barrier ENOSPC on sync.
  disk.failNextBatchOnce = true
  await expect(root.sync()).rejects.toMatchObject({ errno: Errno.ENOSPC })
  expect(driver.awaitsRetry).toBe(true)
  expect(driver.isFaulted).toBe(false)
  expect(internals(driver).pendingBlocks.size).toBeGreaterThan(0)
  expect((await root.readFile("staged/a.bin")).bytes).toEqual(fileA)
  expect((await root.readFile("staged/b.bin")).bytes).toEqual(fileB)

  // Retry succeeds once space is available and persists every staged file byte-identically.
  const receipt = await root.sync()
  expect(receipt.kind).toBe("durable")
  expect(driver.awaitsRetry).toBe(false)
  expect(internals(driver).pendingBlocks.size).toBe(0)

  const reopened = await openMountedDisk(disk.cloneAfterCrash())
  expect((await reopened.root.readFile("staged/a.bin")).bytes).toEqual(fileA)
  expect((await reopened.root.readFile("staged/b.bin")).bytes).toEqual(fileB)
})
