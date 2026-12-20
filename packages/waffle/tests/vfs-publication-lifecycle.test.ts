import { expect, test } from "bun:test"
import { Errno } from "../vfs/errno.js"
import { BLOCK_SIZE } from "../vfs/types.js"
import { replaceWholeFileIfMatches } from "../vfs/worker/conditional-write.js"
import { writeWholeFile } from "../vfs/worker/host-file-io.js"
import { KernelRequestType } from "../vfs/worker/protocol.js"
import { drain, enc, mounted, observe, publish, record } from "./fixtures/diskfs-publication.js"
import { noRoom } from "./fixtures/site-disk.js"

type Volume = Awaited<ReturnType<typeof mounted>>

async function staged({ root }: Volume, bytes = record) {
  const stage = await root.stageFile()
  await stage.write(bytes)
  await stage.finish()
  return stage
}

async function expectProgress(volume: Volume, change: ReturnType<typeof observe>) {
  const append = observe(volume.append())
  await drain()
  expect(append.done()).toBe(true)
  expect(await append.work).toBe(record.length)
  expect(change.done()).toBe(false)
}

test("a refused freeze keeps the open epoch, its writes and a reusable stage", async () => {
  await using volume = await mounted()
  const { root, disk, engine, driver, append } = volume
  const bytes = new Uint8Array(BLOCK_SIZE + 3).fill(9)
  const stage = await staged(volume, bytes)
  await append()
  const earlier = await volume.writeRaw()
  const frozen = observe(earlier.writeWatermark!)
  const before = driver.currentMutationSeq()
  const publishFile = () => root.replaceFile("file", stage, publish)
  let changes = 0
  const stop = engine.onNamespaceChange(() => {
    changes++
  })
  const batch = disk.holdBatch()
  try {
    const refused = observe(publishFile())
    await batch.entered.promise
    batch.release.reject(noRoom())
    await expect(refused.work).rejects.toMatchObject({ errno: Errno.ENOSPC })
    expect(driver.currentMutationSeq()).toBe(before)
    expect(driver.awaitsRetry).toBe(false)
    expect(frozen.done()).toBe(false)
    expect(changes).toBe(0)
    expect((await root.reconcile(publish.operation)).status).toBe("not-committed")
    await expect(root.stat("file")).rejects.toMatchObject({ errno: Errno.ENOENT })
    expect((await root.readFile("history")).bytes).toEqual(record)
    const gate = disk.holdRoot()
    const saved = observe(publishFile())
    await gate.entered.promise
    await drain()
    expect(changes).toBe(1)
    expect((await root.readFile("file")).bytes).toEqual(bytes)
    await expect(publishFile()).rejects.toMatchObject({ errno: Errno.EINVAL })
    await expectProgress(volume, saved)
    gate.release.resolve()
    const result = await saved.work
    expect(result.mutation).toBe(before + 1n)
    expect((await frozen.work).commit).toBe(result.receipt.commit)
    expect(await volume.image()).toEqual({ receipt: true, history: record })
  } finally {
    stop()
    disk.resume()
  }
})

test("re-entry follows the current symlink and consumes the content stage exactly once", async () => {
  await using volume = await mounted()
  const { root, driver, disk } = volume
  await root.symlink("history", "alias")
  const stage = await staged(volume)
  const earlier = disk.holdRoot()
  const own = disk.holdRoot()
  const save = driver.sync(0n)
  await earlier.entered.promise
  const update = () =>
    root.replaceContent("alias", stage, {
      operation: publish.operation,
      durability: publish.durability,
    })
  const changed = observe(update())
  await drain()
  await root.rename("alias", "old")
  await root.symlink("raw", "alias")
  earlier.release.resolve()
  await save
  await own.entered.promise
  await drain()
  expect((await root.readFile("raw")).bytes).toEqual(record)
  expect((await root.readFile("history")).bytes).toHaveLength(0)
  await expect(update()).rejects.toMatchObject({ errno: Errno.EINVAL })
  await expectProgress(volume, changed)
  own.release.resolve()
  await changed.work
})

test("tree attachment and retirement are visible before their receipts", async () => {
  await using volume = await mounted()
  const { root, engine, disk } = volume
  const tree = await root.stageTree()
  await tree.root.mkdir("child")
  const sealed = await tree.seal()
  try {
    const attaching = disk.holdRoot()
    const attached = observe(root.publishTree("tree", sealed, publish))
    await attaching.entered.promise
    await expectProgress(volume, attached)
    expect((await root.stat("tree/child")).kind).toBe("directory")
    expect((await root.reconcile(publish.operation)).status).toBe("not-committed")
    await expect(root.publishTree("second", sealed, publish)).rejects.toMatchObject({
      errno: Errno.EINVAL,
    })
    attaching.release.resolve()
    const { version } = await attached.work
    const bound = await engine.openRoot("/tree")
    try {
      const retiring = disk.holdRoot(true)
      const operation = "retire"
      const retired = observe(
        root.unpublishTree("tree", { operation, ifVersion: version, durability: "durable" }),
      )
      await retiring.entered.promise
      await expectProgress(volume, retired)
      await expect(bound.stat("child")).rejects.toMatchObject({ errno: Errno.ESTALE })
      expect((await root.reconcile(operation)).status).toBe("not-committed")
      retiring.release.resolve()
      const receipt = await retired.work
      expect(await root.reconcile(operation)).toEqual({ status: "committed", receipt })
    } finally {
      await bound.close()
    }
  } finally {
    disk.resume()
    await sealed.release()
  }
})

test("host create, overwrite and conditional writes wait outside both queues", async () => {
  await using volume = await mounted()
  const { root, engine, disk } = volume
  await root.mkdir("out")
  await root.chmod("out", 0o777)
  const path = "/out/result"
  const write = (bytes: Uint8Array) =>
    writeWholeFile(engine, {
      id: 1,
      type: KernelRequestType.WRITE_FILE,
      path,
      bytes,
      durable: true,
    })
  const overwrite = enc.encode("update")
  const requests = [
    () => write(record),
    () => write(overwrite),
    () => replaceWholeFileIfMatches(engine, path, record, true, overwrite, undefined, undefined),
  ]
  for (const request of requests) {
    const gate = disk.holdRoot(true)
    const change = observe(request())
    await Promise.race([gate.entered.promise, change.work])
    await expectProgress(volume, change)
    gate.release.resolve()
    expect((await change.work).durable).toBe(true)
  }
  expect((await root.readFile("out/result")).bytes).toEqual(record)
})

test.each([
  { state: "clean", dirty: false },
  { state: "dirty", dirty: true },
])("release joins publication with a $state successor", async ({ dirty }) => {
  await using volume = await mounted()
  const { driver, disk, link, image } = volume
  const gate = disk.holdRoot()
  const change = observe(link())
  await gate.entered.promise
  if (dirty) await expectProgress(volume, change)
  const closing = observe(driver.release())
  await drain()
  expect(closing.done()).toBe(false)
  await expect(driver.openFileStage()).rejects.toMatchObject({ errno: Errno.EIO })
  gate.release.resolve()
  const published = await change.work
  await closing.work
  expect(await driver.whenReleased()).toEqual([])
  expect(await image()).toEqual({ receipt: true, history: dirty ? record : new Uint8Array() })
  expect(await volume.root.reconcile(publish.operation)).toEqual({
    status: "committed",
    receipt: published.receipt,
  })
})

test("park closes the gate only after the publication and dirty successor land", async () => {
  await using volume = await mounted()
  const { driver, disk, link, image } = volume
  const first = disk.holdRoot()
  const second = disk.holdRoot()
  const publication = observe(link())
  await first.entered.promise
  await expectProgress(volume, publication)
  let closed = false
  const parked = driver.park(async () => {
    closed = true
  }, new AbortController().signal)
  await drain()
  expect(closed).toBe(false)
  first.release.resolve()
  await second.entered.promise
  await publication.work
  expect(closed).toBe(false)
  second.release.resolve()
  await parked
  expect(closed).toBe(true)
  expect(await image()).toEqual({ receipt: true, history: record })
})

test("rollback closes successor stages and preserves a pinned revision of the unsaved append", async () => {
  await using volume = await mounted()
  const { root, driver, disk, history, link } = volume
  const held = disk.holdRoot()
  const publication = observe(link())
  await held.entered.promise
  const bytes = new Uint8Array(BLOCK_SIZE).fill(5)
  await history.write(bytes)
  const stage = await driver.openFileStage()
  const revision = await root.openRevision("history")
  try {
    disk.faults.failDataFlush = true
    held.release.resolve()
    await expect(publication.work).rejects.toMatchObject({ errno: Errno.EIO })
    expect(stage.closed).toBe(true)
    expect((await history.stat()).size).toBe(0n)
    const data = new Uint8Array(BLOCK_SIZE)
    expect(await revision.read(data, 0n)).toBe(bytes.length)
    expect(data).toEqual(bytes)
  } finally {
    disk.resume()
    await revision.close()
  }
})
