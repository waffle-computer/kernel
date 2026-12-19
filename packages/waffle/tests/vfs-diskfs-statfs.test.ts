import { afterEach, expect, test } from "bun:test"
import { diskfsUsage } from "../vfs/diskfs/block-budget.js"
import { DiskfsDriver, EXTENT_STATE_RECLAIMING, FaultingMemoryDisk } from "../vfs/diskfs/index.js"
import { BLOCK_SIZE, Errno, NAME_MAX, ROOT_CALLER, VfsEngine, VfsErrnoError } from "../vfs/index.js"
import { StorageGate } from "../vfs/diskfs/storage-gate.js"
import { VfsOwnerLostError } from "../vfs/shared/owner-lost.js"
import { StatFlagBit, VfsOpcode } from "../vfs/transport/lane-layout.js"
import { statfsAt, statfsOpenFile } from "../vfs/engine-wasi-ops.js"
import { encodeBytePath } from "../vfs/bytes.js"
import { createS2a2KernelEnv } from "./fixtures/s2a2-harness.js"
import { SiteDisk } from "./fixtures/site-disk.js"
import type { VfsRootedFilesystem } from "../vfs/rooted.js"
import { expectErrno } from "./support/driver-conformance.js"

const CAP = 1024n
// At this cap the recovery tree depth is eight, and ordinary growth leaves 16 blocks for deletes.
const RECOVERY_BASE = 24n
const PER_ITEM = 32n
const GROWTH_SLACK = 16n
const LARGE_CAP = 8192n
const KEEP_TAILS = { minTailTruncateBlocks: Number(CAP) }
const cleanup: (() => Promise<void>)[] = []

afterEach(async () => {
  const errors: unknown[] = []
  while (cleanup.length) {
    try {
      await cleanup.pop()!()
    } catch (error) {
      errors.push(error)
    }
  }
  if (errors.length) throw new AggregateError(errors, "Diskfs statistics cleanup failed")
})

async function mount(disk = new FaultingMemoryDisk(), maxBlocks = CAP) {
  const driver = await DiskfsDriver.open(disk, {
    autoGc: false,
    formatIfEmpty: !disk.readOnly,
    maxBlocks,
    readOnly: disk.readOnly,
  })
  cleanup.push(() => driver.release())
  const engine = new VfsEngine()
  await engine.mount({ at: "/", driver })
  const root = await engine.openRoot("/")
  cleanup.push(() => root.close())
  return { disk, driver, root, engine }
}

async function write(root: VfsRootedFilesystem, blocks: number, name = "file", fill = blocks) {
  const file = await root.open(name, { create: true, access: "write" })
  try {
    const bytes = new Uint8Array(blocks * BLOCK_SIZE).fill(fill)
    expect(await file.write(bytes)).toBe(bytes.length)
    return bytes
  } finally {
    await file.close()
  }
}

/** Cross-check the real allocator against the small volume's two budgets. */
async function check(driver: DiskfsDriver, recoveryItems = 0n) {
  const usage = await driver.statfs()
  const occupied = driver.currentAllocatedBlocks - driver.freeBlockCount
  const spares = BigInt(driver.reservedMetadataBlockCount)
  const commit = driver.freeBlockCount > 0n ? 4n : 2n
  const withheld = RECOVERY_BASE + PER_ITEM * recoveryItems + commit + GROWTH_SLACK
  expect(usage).toEqual({
    type: 0x46464157n,
    blockSize: BLOCK_SIZE,
    nameMax: NAME_MAX,
    blocks: CAP,
    freeBlocks: CAP - occupied,
    availableBlocks: CAP - occupied - withheld + spares,
    files: 0n,
    freeFiles: 0n,
  })
  return usage
}

test("metadata spares overlap the growth reserve and available space obeys both limits", () => {
  const allocator = { currentAllocatedBlocks: CAP, freeBlockCount: 40n, liveAllocatedBlocks: 976n }
  expect(diskfsUsage(allocator, CAP, 980n)).toMatchObject({ freeBlocks: 40n, availableBlocks: 4n })
  expect(diskfsUsage(allocator, CAP, 975n).availableBlocks).toBe(0n)
  expect(diskfsUsage(allocator, CAP, 1020n).availableBlocks).toBe(40n)
  expect(diskfsUsage(allocator, 985n, 981n)).toMatchObject({ freeBlocks: 1n, availableBlocks: 1n })
})

test("a smaller cap can leave fewer blocks than the reusable holes, down to zero", async () => {
  const { driver, disk, root } = await mount()
  await write(root, 128)
  await root.sync()
  await root.unlink("file")
  await root.sync()
  await driver.rotateFallbackSlot()
  await driver.collectGarbage(KEEP_TAILS)
  expect(driver.freeBlockCount).toBeGreaterThan(1n)
  expect(driver.reservedMetadataBlockCount).toBeGreaterThan(0)
  const collected = await check(driver)
  const occupied = CAP - collected.freeBlocks
  for (const remaining of [1n, 0n, -1n]) {
    const blocks = occupied + remaining
    const reopened = await mount(disk.cloneAfterCrash({ readOnly: true }), blocks)
    expect(await reopened.driver.statfs()).toMatchObject({
      blocks,
      freeBlocks: remaining > 0n ? remaining : 0n,
      availableBlocks: 0n,
    })
  }
  const holes = driver.freeBlockCount
  await write(root, 8)
  expect(driver.freeBlockCount).toBeLessThan(holes)
  expect((await check(driver)).freeBlocks).toBeLessThan(collected.freeBlocks)
})

test("statfs rejects unrepresentable block counts instead of wrapping the guest record", async () => {
  const { disk } = await mount()
  const pastU64 = 1n << 64n
  for (const blocks of [-1n, pastU64]) {
    const reopened = await mount(disk.cloneAfterCrash({ readOnly: true }), blocks)
    await expectErrno(reopened.driver.statfs(), Errno.EOVERFLOW)
  }
  const fullWidth = await mount(disk.cloneAfterCrash({ readOnly: true }), pastU64 - 1n)
  expect((await fullWidth.driver.statfs()).blocks).toBe(pastU64 - 1n)
})

test("dirty growth, a refused write and a spilled stage use the working allocation", async () => {
  const { driver, disk, root } = await mount()
  const initial = await check(driver)
  const original = await write(root, 8)
  const dirty = await check(driver)
  expect(initial.freeBlocks - dirty.freeBlocks).toBeGreaterThanOrEqual(8n)
  await expectErrno(write(root, Number(CAP)), Errno.ENOSPC)
  expect(await check(driver)).toEqual(dirty)
  expect((await root.readFile("file")).bytes).toEqual(original)

  const stage = await driver.openFileStage()
  const created = await check(driver, 1n)
  const writes = disk.writeCount
  await driver.appendFileStage(stage, new Uint8Array(80 * BLOCK_SIZE))
  expect(disk.writeCount).toBeGreaterThan(writes)
  const spilled = await check(driver, 1n)
  expect(created.freeBlocks - spilled.freeBlocks).toBeGreaterThanOrEqual(80n)
  await driver.abortFileStage(stage)
  expect(stage.closed).toBe(true)
  const aborted = await check(driver)
  expect(aborted.freeBlocks).toBeLessThanOrEqual(spilled.freeBlocks)
  await root.sync()
  await driver.rotateFallbackSlot()
  await driver.collectGarbage(KEEP_TAILS)
  expect((await check(driver)).freeBlocks).toBeGreaterThan(aborted.freeBlocks)
})

test("a directly read-only reopen counts persisted blocks without running stage or orphan recovery", async () => {
  const { driver, disk, root } = await mount()
  await write(root, 16)
  const file = await root.open("file", { access: "read" })
  await root.unlink("file")
  await check(driver, 1n)
  const stage = await driver.openFileStage()
  await driver.appendFileStage(stage, new Uint8Array(80 * BLOCK_SIZE))
  await root.sync()
  const persisted = await check(driver, 2n)

  const frozen = await mount(disk.cloneAfterCrash({ readOnly: true }))
  const readOnly = await check(frozen.driver)
  expect(readOnly.freeBlocks).toBe(persisted.freeBlocks)
  expect(readOnly.availableBlocks).toBe(persisted.availableBlocks + 2n * PER_ITEM)
  expect(frozen.disk.publishCount).toBe(0)
  await expectErrno(frozen.driver.openFileStage(), Errno.EROFS)

  const recovered = await mount(disk.cloneAfterCrash())
  expect(recovered.driver.currentCommitSequence).toBeGreaterThan(driver.currentCommitSequence)
  await check(recovered.driver)
  await recovered.driver.rotateFallbackSlot()
  await recovered.driver.collectGarbage(KEEP_TAILS)
  expect((await check(recovered.driver)).freeBlocks).toBeGreaterThan(readOnly.freeBlocks)
  await file.close()
  await check(driver, 1n)
  await driver.abortFileStage(stage)
  await check(driver)
})

test("a block-backed revision withholds its data through overwrite, unlink and fallback rotation", async () => {
  const { driver, root } = await mount()
  const original = await write(root, 96)
  await root.sync()
  const pinned = await root.openRevision("file")
  await write(root, 96, "file", 2)
  await root.sync()
  await root.unlink("file")
  await root.sync()
  await driver.rotateFallbackSlot()
  await driver.collectGarbage(KEEP_TAILS)
  const retained = await check(driver, 1n)
  expect(retained.freeBlocks).toBeLessThanOrEqual(CAP - 192n)
  const bytes = new Uint8Array(original.length)
  expect(await pinned.read(bytes, 0n)).toBe(original.length)
  expect(bytes).toEqual(original)
  await pinned.close()
  expect((await check(driver)).freeBlocks).toBeLessThanOrEqual(retained.freeBlocks)
  await root.sync()
  await driver.rotateFallbackSlot()
  await driver.collectGarbage(KEEP_TAILS)
  const unpinned = await check(driver)
  expect(CAP - unpinned.freeBlocks).toBeLessThan(96n)
})

test("a failed extent reclaim stays charged until writable recovery finishes it", async () => {
  const { driver, root, disk } = await mount(new FaultingMemoryDisk(), LARGE_CAP)
  const dataBlocks = 128
  await write(root, dataBlocks)
  await root.sync()
  await root.unlink("file")
  await root.sync()
  await driver.rotateFallbackSlot()
  const dataExtent = 1
  disk.faults.failReclaimExtent = dataExtent
  await expectErrno(driver.collectGarbage(KEEP_TAILS), Errno.EIO)
  const extent = driver.listExtentStates().find((ext) => ext.extentId === dataExtent)
  expect(extent).toMatchObject({ state: EXTENT_STATE_RECLAIMING, allocatedBlocks: dataBlocks })
  const failed = await driver.statfs()
  expect(failed.freeBlocks).toBe(LARGE_CAP - driver.currentAllocatedBlocks + driver.freeBlockCount)
  expect(failed.freeBlocks).toBeLessThanOrEqual(LARGE_CAP - BigInt(dataBlocks))
  const recovered = await mount(disk.cloneAfterCrash(), LARGE_CAP)
  expect(recovered.disk.listDurableExtentIds()).not.toContain(dataExtent)
  const after = await recovered.driver.statfs()
  expect(after.freeBlocks).toBe(
    LARGE_CAP - recovered.driver.currentAllocatedBlocks + recovered.driver.freeBlockCount,
  )
  expect(after.freeBlocks).toBeGreaterThan(failed.freeBlocks)
  expect(after.availableBlocks).toBeGreaterThan(failed.availableBlocks)
})

test("ordinary growth can stop while a delete still fits", async () => {
  const { disk, root, driver } = await mount()
  await write(root, 128)
  await root.sync()
  const used = driver.currentAllocatedBlocks
  // This cap has two blocks of growth slack and no free intervals.
  const blocks = used + RECOVERY_BASE + 2n + 2n
  const full = await mount(disk.cloneAfterCrash(), blocks)
  const limits = await full.driver.statfs()
  expect(limits).toMatchObject({ blocks, freeBlocks: 28n, availableBlocks: 0n })
  await expectErrno(full.root.open("new", { access: "write", create: true }), Errno.ENOSPC)
  expect(await full.driver.statfs()).toEqual(limits)
  await full.root.unlink("file")
  await full.root.sync()
  await expectErrno(full.root.stat("file"), Errno.ENOENT)
})

/** Hold a specific disk operation until the assertion that needs it has run. */
function barrier() {
  const entered = Promise.withResolvers<void>()
  const released = Promise.withResolvers<void>()
  return {
    entered: entered.promise,
    hold() {
      entered.resolve()
      return released.promise
    },
    release: released.resolve,
  }
}

class ObservedDisk extends FaultingMemoryDisk {
  readonly gate = new StorageGate()
  readonly waiting = Promise.withResolvers<void>()
  faulted = false
  loss: Error | undefined
  beforePublish?: () => Promise<void>
  beforeWrite?: () => Promise<void>
  batches = 0
  metaReads = 0

  waitIfParked() {
    const wait = this.gate.waitIfClosed()
    if (wait) this.waiting.resolve()
    return wait
  }

  override async publishRoot(...args: Parameters<FaultingMemoryDisk["publishRoot"]>) {
    await this.beforePublish?.()
    return super.publishRoot(...args)
  }

  override async writeBatch(...args: Parameters<FaultingMemoryDisk["writeBatch"]>) {
    this.batches++
    await this.beforeWrite?.()
    return super.writeBatch(...args)
  }

  override async readMeta(...args: Parameters<FaultingMemoryDisk["readMeta"]>) {
    this.metaReads++
    return super.readMeta(...args)
  }

  counters(driver: DiskfsDriver) {
    return {
      reads: this.readCount,
      metaReads: this.metaReads,
      writes: this.writeCount,
      batches: this.batches,
      flushes: this.flushCount,
      publications: this.publishCount,
      mutation: driver.currentMutationSeq(),
      commit: driver.currentCommitSequence,
      retry: driver.awaitsRetry,
    }
  }
}

test("only the path walk needs extent reads, and repeated polls leave dirty work alone", async () => {
  const memory = new ObservedDisk()
  const { root, driver } = await mount(memory)
  await write(root, 8)
  const before = memory.counters(driver)
  const dirty = await driver.statfs()
  for (let i = 0; i < 20; i++) expect(await driver.statfs()).toEqual(dirty)
  expect(memory.counters(driver)).toEqual(before)
  await root.sync()

  const cold = await mount(memory.cloneAfterCrash())
  const options = { caller: ROOT_CALLER, rooted: true, follow: true, cwd: undefined }
  const start = cold.disk.readCount
  const path = await statfsAt(cold.engine, encodeBytePath("/file"), options)
  const pathReads = cold.disk.readCount - start
  const control = await mount(memory.cloneAfterCrash())
  const lookup = control.disk.readCount
  await control.engine.statPath("/file")
  expect(pathReads).toBeGreaterThan(0)
  expect(pathReads).toBe(control.disk.readCount - lookup)

  const file = await cold.engine.openPath("/file", { access: "read" })
  const reads = cold.disk.readCount
  for (let i = 0; i < 20; i++) expect(await statfsOpenFile(cold.engine, file)).toEqual(path)
  expect(cold.disk.readCount).toBe(reads)
  await file.close()
})

test("unreachable pending blocks stay charged until a retry returns them to the allocator", async () => {
  const { driver, disk, root } = await mount()
  await write(root, 80)
  disk.faults.quotaExceededBlocks = 0
  await expectErrno(root.sync(), Errno.ENOSPC)
  const failed = await check(driver)
  await root.unlink("file")
  const unlinked = await check(driver)
  expect(unlinked.freeBlocks).toBeLessThanOrEqual(failed.freeBlocks)
  await expectErrno(root.sync(), Errno.ENOSPC)
  const reclaimed = await check(driver)
  expect(reclaimed.freeBlocks - unlinked.freeBlocks).toBeGreaterThanOrEqual(80n)
  disk.faults.quotaExceededBlocks = undefined
  await root.sync()
  await expectErrno(root.stat("file"), Errno.ENOENT)
})

test("a failed stage spill rolls back before a queued query can see its partial allocation", async () => {
  const disk = new ObservedDisk()
  const { driver } = await mount(disk)
  const stage = await driver.openFileStage()
  const before = await driver.statfs()
  const spill = barrier()
  disk.beforeWrite = spill.hold
  disk.faults.shortWriteNext = true
  const failed = expectErrno(
    driver.appendFileStage(stage, new Uint8Array(80 * BLOCK_SIZE)),
    Errno.EIO,
  )
  await spill.entered
  const during = driver.statfs()
  try {
    expect(driver.currentAllocatedBlocks).toBeGreaterThan(CAP - before.freeBlocks)
  } finally {
    spill.release()
  }
  await failed
  expect(await during).toEqual(before)
  expect(stage.size).toBe(0n)
  await driver.abortFileStage(stage)
})

test("the frozen prefix and a dirty suffix count before ordinary publication completes", async () => {
  const disk = new ObservedDisk()
  const { driver, root } = await mount(disk)
  await write(root, 12, "prefix")
  const publishing = barrier()
  disk.beforePublish = publishing.hold
  const sync = root.sync()
  await publishing.entered
  try {
    const frozen = await driver.statfs()
    expect(frozen.freeBlocks).toBe(CAP - driver.currentAllocatedBlocks)
    expect(frozen.freeBlocks).toBeLessThan(CAP - 12n)
    await write(root, 8, "suffix")
    const before = disk.counters(driver)
    const both = await driver.statfs()
    expect(both.freeBlocks).toBe(CAP - driver.currentAllocatedBlocks)
    expect(both.freeBlocks).toBeLessThanOrEqual(frozen.freeBlocks - 8n)
    expect(disk.counters(driver)).toEqual(before)
  } finally {
    publishing.release()
  }
  await sync
  const reopened = await mount(disk.cloneAfterCrash())
  expect((await reopened.root.stat("prefix")).size).toBe(BigInt(12 * BLOCK_SIZE))
  await expectErrno(reopened.root.stat("suffix"), Errno.ENOENT)
})

test("a query waits behind collection without holding a reader or crediting pending frees", async () => {
  const disk = new ObservedDisk()
  const { driver, root } = await mount(disk)
  await write(root, 128, "old")
  await root.sync()
  await root.unlink("old")
  await root.sync()
  await driver.rotateFallbackSlot()
  const before = await driver.statfs()
  const publishing = barrier()
  disk.beforePublish = publishing.hold
  const collecting = driver.collectGarbage({ minTailTruncateBlocks: Number(CAP) })
  let settled = false
  const sample = driver.statfs().finally(() => {
    settled = true
  })
  try {
    await publishing.entered
    expect(settled).toBe(false)
    expect(driver.freeBlockCount).toBe(0n)
  } finally {
    publishing.release()
  }
  await collecting
  const collected = await sample
  expect(collected).toEqual(await driver.statfs())
  expect(collected.freeBlocks).toBeGreaterThan(before.freeBlocks)
})

async function retryScenario(errno: typeof Errno.ENOSPC | typeof Errno.EIO, query: boolean) {
  const disk = new ObservedDisk()
  const { driver, root } = await mount(disk)
  const bytes = await write(root, 8, "dirty")
  const dirty = query && (await driver.statfs())
  if (errno === Errno.ENOSPC) disk.faults.quotaExceededBlocks = 0
  else disk.faults.shortWriteNext = true
  await expectErrno(root.sync(), errno)
  const failed = disk.counters(driver)
  expect(failed.retry).toBe(true)
  if (dirty) {
    expect(dirty.availableBlocks).toBeGreaterThan(0n)
    for (let i = 0; i < 20; i++) expect(await driver.statfs()).toEqual(dirty)
    expect(disk.counters(driver)).toEqual(failed)
  }
  disk.faults.quotaExceededBlocks = undefined
  await root.sync()
  expect(driver.awaitsRetry).toBe(false)
  const reopened = await mount(disk.cloneAfterCrash())
  expect((await reopened.root.readFile("dirty")).bytes).toEqual(bytes)
  return { failed, saved: disk.counters(driver), allocated: driver.currentAllocatedBlocks }
}

test.each([Errno.ENOSPC, Errno.EIO])(
  "statfs leaves retryable errno %i and its retry unchanged",
  async (errno) => {
    expect(await retryScenario(errno, true)).toEqual(await retryScenario(errno, false))
  },
)

test("a short site reserve changes neither the virtual counts nor the work a query does", async () => {
  const memory = new ObservedDisk()
  const disk = new SiteDisk(true, memory)
  const driver = await DiskfsDriver.open(disk, {
    formatIfEmpty: true,
    maxBlocks: CAP,
    autoGc: { idleMs: 3_600_000 },
  })
  cleanup.push(() => driver.release())
  disk.blocks = disk.used
  let reserves = 0
  disk.onReserve = () => {
    reserves++
  }
  const stage = await driver.openFileStage()
  await driver.appendFileStage(stage, new Uint8Array(8 * BLOCK_SIZE))
  const before = await driver.statfs()
  await expectErrno(driver.sync(0n), Errno.ENOSPC)
  expect(disk.refused).toBeGreaterThan(0)
  expect(before.availableBlocks).toBeGreaterThan(0n)
  const counters = () => ({ ...memory.counters(driver), reserves, measurements: disk.measurements })
  const failed = counters()
  for (let i = 0; i < 20; i++) expect(await driver.statfs()).toEqual(before)
  expect(counters()).toEqual(failed)
  disk.blocks = Number.POSITIVE_INFINITY
  await driver.sync(0n)
  await driver.abortFileStage(stage)
})

async function faultScenario(query: boolean) {
  const disk = new ObservedDisk()
  const { driver, root } = await mount(disk)
  const bytes = await write(root, 4, "prefix")
  const publishing = barrier()
  disk.beforePublish = publishing.hold
  const sync = root.sync()
  await publishing.entered
  const rolledBack = Promise.withResolvers<void>()
  let rollbacks = 0
  driver.onRollback(() => {
    rollbacks++
    rolledBack.resolve()
  })
  const loss = new VfsOwnerLostError("Storage lost after sending the root")
  try {
    await write(root, 3, "suffix")
    disk.loss = loss
    disk.faulted = true
    disk.gate.fail(new Error("gate ended"))
    const first = query ? driver.statfs() : driver.sync(0n)
    await expect(first).rejects.toBe(loss)
    expect(rollbacks).toBe(0)
  } finally {
    publishing.release()
  }
  await sync
  await rolledBack.promise
  const reopened = await mount(disk.cloneAfterCrash())
  expect((await reopened.root.readFile("prefix")).bytes).toEqual(bytes)
  await expectErrno(reopened.root.stat("suffix"), Errno.ENOENT)
  expect(driver.currentMutationSeq()).toBe(reopened.driver.currentMutationSeq())
  if (query) await expect(driver.statfs()).rejects.toBe(loss)
  await root.close()
  await driver.release()
  if (query) await expect(driver.statfs()).rejects.toBe(loss)
  expect(rollbacks).toBe(1)
  return { rollbacks, counters: disk.counters(driver) }
}

test("discovering storage loss defers one rollback and preserves a root already publishing", async () => {
  expect(await faultScenario(true)).toEqual(await faultScenario(false))
})

test("a publication fault, relinquishment and retirement all refuse cached statistics", async () => {
  const disk = new ObservedDisk()
  const { driver, root } = await mount(disk)
  await write(root, 2, "file")
  disk.faults.failMetaFlush = true
  await expectErrno(root.sync(), Errno.EIO)
  await expectErrno(driver.statfs(), Errno.EIO)
  const gone = await mount(new ObservedDisk())
  gone.driver.relinquish()
  await expectErrno(gone.driver.statfs(), Errno.EIO)
  const closing = await mount(new ObservedDisk())
  await closing.root.close()
  const admitted = closing.driver.statfs()
  const retired = closing.driver.release()
  await expectErrno(admitted, Errno.EIO)
  await retired
  await expectErrno(closing.driver.statfs(), Errno.EIO)
})

test("a park ahead of sampling waits off the chain and resumes at the new tail", async () => {
  const disk = new ObservedDisk()
  const { driver } = await mount(disk)
  const parking = driver.park(() => disk.gate.close(), new AbortController().signal)
  const query = driver.statfs()
  await parking
  await disk.waiting.promise
  // A cached mutation can still finish on the chain while the query waits outside it.
  const stage = await driver.openFileStage()
  const appending = driver.appendFileStage(stage, new Uint8Array(8 * BLOCK_SIZE))
  disk.gate.open()
  await appending
  expect(await query).toEqual(await driver.statfs())
  await driver.abortFileStage(stage)
})

test("failed gates wake waiters and win over generic retirement or publication errors", async () => {
  const disk = new ObservedDisk()
  const { driver } = await mount(disk)
  await disk.gate.close()
  const query = driver.statfs()
  await disk.waiting.promise
  const shutdown = new VfsErrnoError(Errno.ECANCELED, "Shutting down")
  disk.gate.fail(shutdown)
  driver.relinquish()
  disk.faulted = true
  await expect(query).rejects.toBe(shutdown)
  await expect(driver.statfs()).rejects.toBe(shutdown)
})

test("STATFS_AT pins a detached volume through concurrent last close", async () => {
  const env = await createS2a2KernelEnv()
  const disk = new ObservedDisk()
  const driver = await DiskfsDriver.open(disk, { formatIfEmpty: true, autoGc: false })
  const mount = await env.engine.mount({ at: "/disk", driver, createMountPoint: true })
  const { client } = env.attachGuest(ROOT_CALLER)
  const fds = env.processTable.requireProcess(ROOT_CALLER.contextKey).fds
  const ask = (fd: number) =>
    client.invokeAsync(VfsOpcode.STATFS_AT, StatFlagBit.EMPTY_PATH, BigInt(fd), 0n, 0n)
  try {
    const fd = await client.open("/disk", { access: "path", directory: true })
    const ofd = fds.require(fd).ofd
    const path = await client.invokeAsync(
      VfsOpcode.STATFS_AT,
      StatFlagBit.FOLLOW | StatFlagBit.ROOTED,
      -1n,
      0n,
      0n,
      encodeBytePath("/disk"),
    )
    expect(path.errno).toBe(0)
    await env.engine.unmount(mount.id, { detach: true })
    await disk.gate.close()
    const reply = ask(fd)
    await disk.waiting.promise
    fds.close(fd)
    expect(ofd.pinned).toBe(true)
    expect(ofd.refCount).toBe(0)
    expect(driver.isReleased).toBe(false)
    disk.gate.open()
    const result = await reply
    expect(result.errno).toBe(0)
    expect(result.payload).toEqual(path.payload)
    expect(ofd.pinned).toBe(false)
    await driver.whenReleased()
    expect((await ask(fd)).errno).toBe(Errno.EBADF)
  } finally {
    disk.gate.open()
    await env.dispose()
    await driver.release()
  }
})
