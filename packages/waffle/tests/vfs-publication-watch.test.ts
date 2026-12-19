import { expect, test } from "bun:test"
import type { ExtentDisk } from "../vfs/diskfs/disk.js"
import { DiskfsDriver } from "../vfs/diskfs/index.js"
import { VfsEngine } from "../vfs/engine.js"
import { Errno, VfsErrnoError } from "../vfs/errno.js"
import { PublicRootedHandle } from "../vfs/public/handles.js"
import type { CommitReceipt, FilesystemDriver, WatchBatch } from "../vfs/types.js"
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
