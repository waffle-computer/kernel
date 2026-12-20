import { expect, test } from "bun:test"
import type { ExtentDisk } from "../vfs/diskfs/disk.js"
import { DiskfsDriver } from "../vfs/diskfs/index.js"
import { statfsAt, statfsOpenFile } from "../vfs/engine-wasi-ops.js"
import { VfsEngine } from "../vfs/engine.js"
import { Errno, VfsErrnoError } from "../vfs/errno.js"
import { StatfsFlag } from "../vfs/kernel/statfs.js"
import { PublicRootedHandle } from "../vfs/public/handles.js"
import {
  BLOCK_SIZE,
  ROOT_CALLER,
  type CommitReceipt,
  type FilesystemDriver,
  type WatchBatch,
} from "../vfs/types.js"
import { VfsWatchManager } from "../vfs/watch.js"
import {
  drain,
  enc,
  Gate,
  mounted,
  observe,
  PublicationDisk,
  publish,
} from "./fixtures/diskfs-publication.js"
import { SiteDisk } from "./fixtures/site-disk.js"

function watch(root: PublicRootedHandle) {
  const controller = new AbortController()
  const batches: WatchBatch[] = []
  async function collect() {
    for await (const batch of root.watch({ signal: controller.signal })) batches.push(batch)
  }
  const finished = collect()
  return {
    batches,
    async [Symbol.asyncDispose]() {
      controller.abort()
      await finished
    },
  }
}

test("watchers see the link before a rename and only the frozen prefix becomes durable", async () => {
  await using volume = await mounted()
  const { root, disk, driver, link } = volume
  await using events = watch(root)
  const gate = disk.holdRoot(true)
  const change = observe(link())
  await gate.entered.promise
  const mutation = driver.currentMutationSeq()
  const renamed = observe(root.rename("link", "moved"))
  await drain()
  expect(renamed.done()).toBe(true)
  await renamed.work
  expect(events.batches).toMatchObject([
    { kind: "changes", mutation, changes: [{ kind: "create", path: enc.encode("link") }] },
    {
      kind: "changes",
      mutation: mutation + 1n,
      changes: [{ kind: "rename", path: enc.encode("moved"), from: enc.encode("link") }],
    },
  ])
  expect(change.done()).toBe(false)
  gate.release.resolve()
  const { receipt } = await change.work
  expect(events.batches[2]).toMatchObject({
    kind: "durable",
    receipt: { commit: receipt.commit, throughMutation: mutation },
  })
  const replay = await link()
  expect(replay.receipt).toEqual(receipt)
  expect(events.batches).toHaveLength(3)
})

test("a durable retry returns the original mutation while the watch covers the entire freeze", async () => {
  await using volume = await mounted()
  const { root, disk, driver, link } = volume
  const visible = await root.replaceSymlink("link", "new", { ...publish, durability: "visible" })
  await volume.append()
  const throughMutation = driver.currentMutationSeq()
  expect(throughMutation).toBeGreaterThan(visible.mutation)
  await using events = watch(root)
  const gate = disk.holdRoot(true)
  const retry = observe(link())
  await gate.entered.promise
  await drain()
  expect(events.batches).toEqual([])
  expect((await root.reconcile(publish.operation)).status).toBe("not-committed")
  gate.release.resolve()
  const result = await retry.work
  expect(result.receipt.throughMutation).toBe(visible.mutation)
  expect(events.batches).toMatchObject([
    { kind: "durable", receipt: { commit: result.receipt.commit, throughMutation } },
  ])
})

test("a failed barrier publishes no watermark and a waiting publisher never applies", async () => {
  await using volume = await mounted()
  const { root, disk, driver, link } = volume
  await using events = watch(root)
  const gate = disk.holdRoot()
  const publication = observe(link())
  await gate.entered.promise
  const waiting = observe(
    root.replaceSymlink("second", "other", { ...publish, operation: "waiting" }),
  )
  await drain()
  expect(events.batches).toMatchObject([{ kind: "changes", changes: [{ kind: "create" }] }])
  disk.faults.failMetaFlush = true
  gate.release.resolve()
  await expect(publication.work).rejects.toMatchObject({ errno: Errno.EIO })
  await expect(waiting.work).rejects.toMatchObject({ errno: Errno.EIO })
  expect(await volume.lookup()).toBeUndefined()
  expect(events.batches).toHaveLength(1)
  expect(driver.isFaulted).toBe(true)
  expect((await root.reconcile(publish.operation)).status).toBe("not-committed")
  expect((await volume.image()).receipt).toBe(false)
})

async function mount(disk: ExtentDisk, engine = new VfsEngine()) {
  const driver = await DiskfsDriver.open(disk, { formatIfEmpty: true })
  const { id } = await engine.mount({ at: "/", driver })
  const inner = await engine.openRoot("/")
  const root = new PublicRootedHandle(Symbol(), engine, inner, driver, new Map())
  let closing: Promise<void> | undefined
  function unmount() {
    return (closing ??= root.close().then(() => engine.unmount(id)))
  }
  return { driver, root, id, unmount, [Symbol.asyncDispose]: unmount }
}

/** Only a loan can save the next publication alongside this deletion. */
async function fillSite(disk: SiteDisk, root: PublicRootedHandle) {
  await root.symlink("old", "saved")
  await root.sync()
  disk.blocks = disk.used
  await root.unlink("saved")
  return disk.reserved
}

test("a fatal reserve restoration preserves the landed publication and both watch batches", async () => {
  const disk = new SiteDisk(true)
  await using volume = await mount(disk)
  const { driver, root } = volume
  const reserve = await fillSite(disk, root)
  const commit = driver.currentCommitSequence + 1n
  const mutation = driver.currentMutationSeq() + 1n
  const restoring = new Gate()
  disk.onPublished = () => {
    disk.onReserve = () => restoring.wait()
  }
  let rollbacks = 0
  const stop = driver.onRollback(() => {
    rollbacks++
  })
  await using events = watch(root)
  try {
    const publication = observe(root.replaceSymlink("link", "new", publish))
    await Promise.race([restoring.entered.promise, publication.work])
    expect(disk.reserved).toBeLessThan(reserve)
    const recorded = await root.reconcile(publish.operation)
    expect(recorded.status).toBe("committed")
    const next = observe(driver.openFileStage())
    await drain()
    expect(next.done()).toBe(false)
    expect(publication.done()).toBe(false)
    disk.faulted = true
    restoring.release.reject(new VfsErrnoError(Errno.EIO, "reserve restoration failed"))
    const { receipt } = await publication.work
    expect(recorded).toEqual({ status: "committed", receipt })
    expect(rollbacks).toBe(1)
    const landed = { kind: "durable", volume: driver.volumeId, commit, throughMutation: mutation }
    expect(receipt).toMatchObject({ ...landed, operation: publish.operation, effect: "published" })
    expect(events.batches).toMatchObject([
      { kind: "changes", mutation, changes: [{ kind: "create", path: enc.encode("link") }] },
      { kind: "durable", receipt: landed },
    ])
    expect(await root.readlink("link")).toEqual(enc.encode("new"))
    await expect(next.work).rejects.toMatchObject({ errno: Errno.EIO })
    await expect(driver.sync(0n)).rejects.toMatchObject({ errno: Errno.EIO })
    expect(driver.isFaulted).toBe(true)
    await volume.unmount()
    expect(await driver.whenReleased()).toMatchObject([{ errno: Errno.EIO }])
    expect(rollbacks).toBe(1)
    expect(await root.reconcile(publish.operation)).toEqual(recorded)
    await using reopened = await mount(disk.cloneAfterCrash())
    expect(await reopened.root.reconcile(publish.operation)).toEqual(recorded)
    expect(await reopened.root.readlink("link")).toEqual(enc.encode("new"))
  } finally {
    stop()
    restoring.release.resolve()
  }
})

test("a failed publication that borrowed the reserve still rejects before repayment", async () => {
  const disk = new SiteDisk(true)
  await using volume = await mount(disk)
  const { root } = volume
  const reserve = await fillSite(disk, root)
  const failure = new VfsErrnoError(Errno.EIO, "root publication failed")
  disk.beforePublish = async () => {
    disk.faulted = true
    throw failure
  }
  await using events = watch(root)
  await expect(root.replaceSymlink("link", "new", publish)).rejects.toBe(failure)
  expect(disk.reserved).toBeLessThan(reserve)
  expect(events.batches).toEqual([])
  expect((await root.reconcile(publish.operation)).status).toBe("not-committed")
  expect(await root.readlink("saved")).toEqual(enc.encode("old"))
})

class RecordingWatches extends VfsWatchManager {
  readonly durable: { driver: FilesystemDriver; receipt: CommitReceipt }[] = []

  override emitDurableForDriver(driver: FilesystemDriver, receipt: CommitReceipt) {
    this.durable.push({ driver, receipt })
    super.emitDurableForDriver(driver, receipt)
  }
}

test("unmount joins a held acknowledgment and saves the successor without notifying the remount", async () => {
  const watches = new RecordingWatches()
  const engine = new VfsEngine({ watches })
  const disk = new PublicationDisk()
  await using original = await mount(disk, engine)
  const { driver, root } = original
  const ack = disk.holdRoot(true)
  const successor = disk.holdRoot()
  try {
    const publication = observe(root.replaceSymlink("link", "new", publish))
    await ack.entered.promise
    const mutation = driver.currentMutationSeq()
    const rename = observe(root.rename("link", "moved"))
    await drain()
    expect(rename.done()).toBe(true)
    await rename.work
    const closing = observe(original.unmount())
    await drain()
    expect(engine.getDriverForMount(original.id)).toBeUndefined()
    expect(closing.done()).toBe(false)
    expect(publication.done()).toBe(false)
    expect(watches.durable).toEqual([])
    await using replacement = await mount(disk.cloneAfterCrash({ readOnly: true }), engine)
    expect(replacement.driver.volumeId).toBe(driver.volumeId)
    await using events = watch(replacement.root)
    ack.release.resolve()
    await Promise.race([successor.entered.promise, closing.work])
    await drain()
    expect(publication.done()).toBe(true)
    const { receipt } = await publication.work
    expect(closing.done()).toBe(false)
    expect(watches.durable).toHaveLength(1)
    expect(watches.durable[0]?.driver).toBe(driver)
    expect(watches.durable[0]?.receipt).toEqual({
      kind: "durable",
      volume: driver.volumeId,
      commit: receipt.commit,
      throughMutation: mutation,
    })
    expect(await replacement.root.readlink("link")).toEqual(enc.encode("new"))
    successor.release.resolve()
    await closing.work
    expect(driver.isReleased).toBe(true)
    expect(await driver.whenReleased()).toEqual([])
    expect(watches.durable).toHaveLength(1)
    expect(events.batches).toEqual([])
    await using saved = await mount(disk.cloneAfterCrash({ readOnly: true }))
    expect(await saved.root.readlink("moved")).toEqual(enc.encode("new"))
    expect(await saved.root.reconcile(publish.operation)).toEqual({ status: "committed", receipt })
  } finally {
    disk.resume()
  }
})

test("a pending fill releases warm writes and reports just its frozen prefix", async () => {
  await using volume = await mounted()
  const { root, disk, driver } = volume
  const bytes = enc.encode("filled")
  await root.createPending("program", {
    mode: 0o755,
    size: BigInt(bytes.length),
    sha256: new Bun.CryptoHasher("sha256").update(bytes).digest("hex"),
  })
  const file = await root.stat("program")
  const stage = await root.stageFile()
  await stage.write(bytes)
  await stage.finish()
  await using events = watch(root)
  const gate = disk.holdRoot(true)
  const fill = observe(root.fillPending(file, stage, { durability: "durable" }))
  try {
    await gate.entered.promise
    const mutation = driver.currentMutationSeq()
    const append = observe(volume.append())
    await drain()
    expect(append.done()).toBe(true)
    await append.work
    expect(fill.done()).toBe(false)
    expect((await root.readFile("program")).bytes).toEqual(bytes)
    expect(events.batches).toMatchObject([
      { kind: "changes", mutation, changes: [{ kind: "modify", path: enc.encode("program") }] },
      { kind: "changes", mutation: mutation + 1n },
    ])
    gate.release.resolve()
    await fill.work
    expect(events.batches[2]).toMatchObject({
      kind: "durable",
      receipt: { throughMutation: mutation },
    })
    expect(events.batches).toHaveLength(3)
  } finally {
    gate.release.resolve()
    await fill.work
  }
})

// Default two-GiB volume with no outstanding orphan or persisted stage.
const DEFAULT_CAPACITY_BLOCKS = 524288n
const RECOVERY_RESERVE_BLOCKS = 3n * 16n
const GROWTH_RESERVE_BLOCKS = 256n
const ROOT_STATFS_OPTIONS = { caller: ROOT_CALLER, rooted: true, follow: true, cwd: undefined }

function allocatorSnapshot(driver: DiskfsDriver) {
  return {
    allocated: driver.currentAllocatedBlocks,
    reusable: driver.freeBlockCount,
    spares: BigInt(driver.reservedMetadataBlockCount),
    commit: driver.currentCommitSequence,
    mutation: driver.currentMutationSeq(),
  }
}

function expectedSpace(driver: DiskfsDriver) {
  const { allocated, reusable, spares } = allocatorSnapshot(driver)
  const freeBlocks = DEFAULT_CAPACITY_BLOCKS - allocated + reusable
  const reserve = RECOVERY_RESERVE_BLOCKS + GROWTH_RESERVE_BLOCKS + (reusable ? 4n : 2n)
  expect(spares).toBeLessThan(reserve)
  return {
    blocks: DEFAULT_CAPACITY_BLOCKS,
    freeBlocks,
    availableBlocks: freeBlocks - reserve + spares,
  }
}

type MountedVolume = Awaited<ReturnType<typeof mounted>>

function volumeSnapshot({ disk, driver }: MountedVolume) {
  return {
    ...allocatorSnapshot(driver),
    reads: disk.readCount,
    writes: disk.writeCount,
    flushes: disk.flushCount,
    roots: disk.publishCount,
  }
}

async function checkStatfsSample(volume: MountedVolume) {
  const { engine, driver, history } = volume
  const before = volumeSnapshot(volume)
  const query = observe(Promise.all([driver.statfs(), statfsOpenFile(engine, history)]))
  await drain()
  expect(query.done()).toBe(true)
  const [direct, fd] = await query.work
  expect(volumeSnapshot(volume)).toEqual(before)
  expect(direct).toMatchObject(expectedSpace(driver))
  expect(fd).toEqual({ usage: direct, fsid: driver.devId, flags: StatfsFlag.VALID })
  const path = observe(statfsAt(engine, enc.encode("/history"), ROOT_STATFS_OPTIONS))
  await drain()
  expect(path.done()).toBe(true)
  expect(await path.work).toEqual(fd)
  expect(volumeSnapshot(volume)).toEqual(before)
  return direct
}

async function verifyPublicationStats(afterFlush: boolean) {
  await using volume = await mounted()
  const { driver, disk, root, history } = volume
  await using events = watch(root)
  const before = volumeSnapshot(volume)
  const gate = disk.holdRoot(afterFlush)
  const change = observe(volume.link())
  try {
    await Promise.race([gate.entered.promise, change.work])
    expect(change.done()).toBe(false)
    const mutation = driver.currentMutationSeq()
    const prefix = await checkStatfsSample(volume)
    expect(mutation).toBe(before.mutation + 1n)
    expect(prefix.freeBlocks).toBeLessThan(
      DEFAULT_CAPACITY_BLOCKS - before.allocated + before.reusable,
    )
    const blocks = 8
    const bytes = new Uint8Array(blocks * BLOCK_SIZE).fill(37)
    const next = observe(history.write(bytes))
    await drain()
    expect(next.done()).toBe(true)
    expect(await next.work).toBe(bytes.length)
    const both = await checkStatfsSample(volume)
    expect(both.freeBlocks).toBeLessThanOrEqual(prefix.freeBlocks - BigInt(blocks))
    expect(both.availableBlocks).toBeLessThan(prefix.availableBlocks)
    const successor = driver.currentMutationSeq()
    expect(successor).toBe(mutation + 1n)
    expect(events.batches).toMatchObject([
      { kind: "changes", mutation },
      { kind: "changes", mutation: successor },
    ])
    const heldImage = await volume.image()
    expect(heldImage.receipt).toBe(afterFlush)
    expect(heldImage.history.length).toBe(0)
    expect(change.done()).toBe(false)
    expect(disk.publishCount).toBe(before.roots + Number(afterFlush))
    gate.release.resolve()
    const { receipt } = await change.work
    expect(receipt.throughMutation).toBe(mutation)
    expect(receipt.commit).toBe(before.commit + 1n)
    expect(events.batches).toHaveLength(3)
    expect(events.batches[2]).toMatchObject({
      kind: "durable",
      receipt: { commit: receipt.commit, throughMutation: mutation },
    })
    const ack = await checkStatfsSample(volume)
    expect(ack).toEqual(both)
    expect(disk.publishCount).toBe(before.roots + 1)
    expect(events.batches).toHaveLength(3)
    expect(await volume.image()).toEqual({ receipt: true, history: new Uint8Array() })
    const synced = await root.sync()
    await drain()
    expect(synced).toMatchObject({ kind: "durable", throughMutation: successor })
    expect(events.batches).toHaveLength(4)
    expect(events.batches[3]).toMatchObject({ kind: "durable", receipt: synced })
    expect((await volume.image()).history).toEqual(bytes.slice(0, 6))
  } finally {
    gate.release.resolve()
    await change.work
  }
}

test("publication stats count frozen and successor blocks before flush", () =>
  verifyPublicationStats(false))

test("publication stats count frozen and successor blocks after flush", () =>
  verifyPublicationStats(true))

async function runRepaymentStatfsProbe(probe: boolean) {
  const disk = new SiteDisk(true)
  const engine = new VfsEngine()
  await using volume = await mount(disk, engine)
  const { root, driver } = volume
  const reserve = await fillSite(disk, root)
  const commit = driver.currentCommitSequence + 1n
  const mutation = driver.currentMutationSeq() + 1n
  const gate = new Gate()
  const counts = { roots: 0, reads: 0, writes: 0, reserves: 0, rollbacks: 0 }
  disk.onRead = () => {
    counts.reads++
  }
  disk.onWrite = () => {
    counts.writes++
  }
  disk.onPublished = () => {
    counts.roots++
    disk.onReserve = () => {
      counts.reserves++
      return gate.wait()
    }
  }
  const counters = () => ({
    ...counts,
    ...allocatorSnapshot(driver),
    reserved: disk.reserved,
    measurements: disk.measurements,
  })
  const stop = driver.onRollback(() => {
    counts.rollbacks++
  })
  await using events = watch(root)
  const publication = observe(root.replaceSymlink("link", "new", publish))
  try {
    await Promise.race([gate.entered.promise, publication.work])
    expect(disk.reserved).toBeLessThan(reserve)
    const recorded = await root.reconcile(publish.operation)
    expect(recorded.status).toBe("committed")
    const frozen = counters()
    const stat = probe ? observe(driver.statfs()) : undefined
    const path = probe ? observe(statfsAt(engine, enc.encode("/"), ROOT_STATFS_OPTIONS)) : undefined
    await drain()
    expect(publication.done()).toBe(false)
    expect(stat?.done() ?? false).toBe(false)
    expect(path?.done() ?? false).toBe(false)
    expect(counters()).toEqual(frozen)
    expect(events.batches).toEqual([])
    const next = observe(driver.openFileStage())
    await drain()
    expect(next.done()).toBe(false)
    disk.faulted = true
    gate.release.reject(new VfsErrnoError(Errno.EIO, "fatal repayment"))
    const { receipt } = await publication.work
    if (stat) await expect(stat.work).rejects.toMatchObject({ errno: Errno.EIO })
    if (path) await expect(path.work).rejects.toMatchObject({ errno: Errno.EIO })
    await expect(next.work).rejects.toMatchObject({ errno: Errno.EIO })
    expect(recorded).toEqual({ status: "committed", receipt })
    expect(receipt).toMatchObject({
      commit,
      throughMutation: mutation,
      operation: publish.operation,
    })
    expect(events.batches).toMatchObject([
      { kind: "changes", mutation, changes: [{ kind: "create", path: enc.encode("link") }] },
      { kind: "durable", receipt: { commit, throughMutation: mutation } },
    ])
    expect(events.batches).toHaveLength(2)
    expect(counts.rollbacks).toBe(1)
    const rolled = counters()
    expect(allocatorSnapshot(driver)).toMatchObject({ commit, mutation })
    expect(rolled).toEqual({ ...frozen, rollbacks: 1 })
    if (probe) await expect(driver.statfs()).rejects.toMatchObject({ errno: Errno.EIO })
    expect(counters()).toEqual(rolled)
    expect(events.batches).toHaveLength(2)
    expect(await root.readlink("link")).toEqual(enc.encode("new"))
    await volume.unmount()
    expect(await driver.whenReleased()).toMatchObject([{ errno: Errno.EIO }])
    expect(counts.rollbacks).toBe(1)
    expect(await root.reconcile(publish.operation)).toEqual(recorded)
    await using reopened = await mount(disk.cloneAfterCrash())
    expect(await reopened.root.reconcile(publish.operation)).toEqual(recorded)
    expect(await reopened.root.readlink("link")).toEqual(enc.encode("new"))
    await expect(reopened.root.stat("saved")).rejects.toMatchObject({ errno: Errno.ENOENT })
    const recovered = await reopened.driver.statfs()
    expect(recovered).toMatchObject(expectedSpace(reopened.driver))
    expect(allocatorSnapshot(reopened.driver)).toEqual(allocatorSnapshot(driver))
    return { frozen, rolled, recovered, counts }
  } finally {
    stop()
    gate.release.resolve()
    await publication.work
  }
}

test("publication stats join repayment and reject after one rollback to the landed prefix", async () => {
  const control = await runRepaymentStatfsProbe(false)
  const probed = await runRepaymentStatfsProbe(true)
  expect(probed).toEqual(control)
})
