import { afterEach, expect, test } from "bun:test"
import type { ExtentDisk } from "../vfs/diskfs/disk.js"
import { DiskfsDriver, FaultingMemoryDisk } from "../vfs/diskfs/index.js"
import { VfsEngine } from "../vfs/engine.js"
import { TmpfsDriver } from "../vfs/tmpfs.js"
import { DriverKind, MutationKind, ROOT_CALLER, type WatchBatch } from "../vfs/types.js"

const storageKinds = [DriverKind.TMPFS, DriverKind.DISKFS] as const
const cleanup: (() => Promise<unknown>)[] = []
afterEach(async () => {
  for (const close of cleanup.splice(0).toReversed()) await close()
})

async function openStoredFile(storage: (typeof storageKinds)[number], sync = false) {
  const engine = new VfsEngine()
  const driver =
    storage === DriverKind.TMPFS
      ? new TmpfsDriver({ budget: engine.tmpfsBudget })
      : await DiskfsDriver.open(new FaultingMemoryDisk(), { formatIfEmpty: true })
  const mount = await engine.mount({ at: "/", driver })
  cleanup.push(() => engine.unmount(mount.id))
  const root = await engine.openRoot("/")
  cleanup.push(() => root.close())
  const file = await root.open("before", { access: "readwrite", create: true, append: true, sync })
  cleanup.push(() => file.close())
  return { driver, file, root }
}

async function collectChanges(watcher: AsyncIterator<WatchBatch>) {
  const changes: string[] = []
  const decoder = new TextDecoder()
  let lastMutation = 0n
  while (true) {
    const batch = await watcher.next()
    if (batch.done || batch.value.kind !== "changes") throw new Error("Expected changes")
    expect(batch.value.mutation).toBeGreaterThan(lastMutation)
    lastMutation = batch.value.mutation
    for (const change of batch.value.changes) {
      const path = decoder.decode(change.path)
      if (path === "end") return changes
      changes.push(`${change.kind} ${path}`)
    }
  }
}

for (const storage of storageKinds) {
  test(`${storage} reports no placement for an empty append`, async () => {
    const { driver, file } = await openStoredFile(storage)
    await file.write(Uint8Array.of(1))
    const applied = await driver.apply(ROOT_CALLER, {
      kind: MutationKind.WRITE,
      inode: file.inode,
      offset: 0n,
      append: true,
      bytes: new Uint8Array(),
    })
    expect(applied.bytesWritten).toBe(0)
    expect(applied.noMutation).toBe(true)
    expect(applied.newOffset).toBeUndefined()
  })

  test.each([false, true])(
    `${storage} empty append preserves a public handle's shared cursor (sync=%p)`,
    async (sync) => {
      const { file } = await openStoredFile(storage, sync)
      const duplicate = await file.duplicate()
      cleanup.push(() => duplicate.close())
      await file.write(new TextEncoder().encode("seed"))
      await duplicate.seek(1n, "start")
      const before = await file.stat()
      expect(await file.write(new Uint8Array())).toBe(0)
      expect(await duplicate.seek(0n, "current")).toBe(1n)
      expect(await duplicate.write(new Uint8Array(), { offset: 10n })).toBe(0)
      expect(await file.stat()).toEqual(before)
      const next = new Uint8Array(1)
      expect(await file.read(next)).toBe(1)
      expect(new TextDecoder().decode(next)).toBe("e")
    },
  )

  test(`${storage} a watcher that read a prefix still sees later frames of the same write`, async () => {
    const { file, root } = await openStoredFile(storage)
    const watcher = root.watch()[Symbol.asyncIterator]()
    cleanup.push(async () => watcher.return?.())
    const first = watcher.next()
    const frames = [Uint8Array.of(1), Uint8Array.of(2), Uint8Array.of(3)]
    expect(await file.writeFramed(async () => frames.shift())).toBe(3)
    await root.mkdir("end")
    expect((await first).value).toMatchObject({ kind: "changes", changes: [{ kind: "modify" }] })
    expect(await collectChanges(watcher)).toEqual(["modify before"])
  })

  test.each(["rename", "unlink", "uninterrupted"])(
    `${storage} orders streamed watch changes across %s`,
    async (action) => {
      const { root, file } = await openStoredFile(storage)
      const watcher = root.watch()[Symbol.asyncIterator]()
      cleanup.push(async () => watcher.return?.())
      let frame = 0
      const count = await file.writeFramed(async () => {
        if (frame === 2 && action === "rename") await root.rename("before", "after")
        if (frame === 2 && action === "unlink") await root.unlink("before")
        if (frame === 4) return undefined
        return Uint8Array.of(++frame)
      })
      expect(count).toBe(4)
      await root.mkdir("end")
      const expected = ["modify before"]
      if (action === "rename") expected.push("rename after", "modify after")
      if (action === "unlink") expected.push("remove before")
      expect(await collectChanges(watcher)).toEqual(expected)
    },
  )
}

async function openSyncedDiskFile(disk: ExtentDisk) {
  const engine = new VfsEngine()
  const driver = await DiskfsDriver.open(disk, { formatIfEmpty: true })
  const mount = await engine.mount({ at: "/", driver })
  cleanup.push(() => engine.unmount(mount.id))
  const root = await engine.openRoot("/")
  cleanup.push(() => root.close())
  const file = await root.open("before", { access: "readwrite", create: true, append: true })
  cleanup.push(() => file.close())
  await root.sync()
  const watcher = root.watch()[Symbol.asyncIterator]()
  cleanup.push(async () => watcher.return?.())
  return { root, file, watcher }
}

test("diskfs preserves post-rename modify after rollback rewinds mutationSeq between frames", async () => {
  const disk = new FaultingMemoryDisk()
  const { root, file, watcher } = await openSyncedDiskFile(disk)

  let frame = 0
  const count = await file.writeFramed(async () => {
    if (frame === 1) {
      disk.faults.shortWriteNext = true
      await expect(root.sync()).rejects.toThrow()
      await root.rename("before", "after")
    }
    if (frame === 2) return undefined
    return Uint8Array.of(++frame)
  })
  expect(count).toBe(2)
  await root.mkdir("end")

  const seen: string[] = []
  const decoder = new TextDecoder()
  while (true) {
    const batch = await watcher.next()
    if (batch.done || batch.value.kind !== "changes") throw new Error("Expected changes")
    const entries = batch.value.changes.map((c) => `${c.kind} ${decoder.decode(c.path)}`)
    if (entries.includes("create end")) break
    seen.push(`mut=${batch.value.mutation} [${entries.join(", ")}]`)
  }
  expect(seen).toEqual(["mut=2 [modify before]", "mut=2 [rename after]", "mut=3 [modify after]"])
})

test("diskfs does not coalesce non-O_SYNC frames across a concurrent sync epoch freeze", async () => {
  const baseDisk = new FaultingMemoryDisk()
  let holdPublish = false
  let publishEntered: (() => void) | undefined
  let releasePublish: (() => void) | undefined
  const publishStarted = new Promise<void>((resolve) => {
    publishEntered = resolve
  })
  const publishGate = new Promise<void>((resolve) => {
    releasePublish = resolve
  })
  const disk: ExtentDisk = {
    backend: baseDisk.backend,
    readOnly: baseDisk.readOnly,
    provisionExtent: (extent) => baseDisk.provisionExtent(extent),
    read: (address, into) => baseDisk.read(address, into),
    write: (address, bytes) => baseDisk.write(address, bytes),
    readMeta: (slot, into) => baseDisk.readMeta(slot, into),
    publishRoot: async (expectedSequence, slot, bytes) => {
      if (holdPublish) {
        holdPublish = false
        publishEntered?.()
        await publishGate
      }
      return baseDisk.publishRoot(expectedSequence, slot, bytes)
    },
    truncateExtent: (extent, blockCount) => baseDisk.truncateExtent(extent, blockCount),
    reclaimExtent: (extent) => baseDisk.reclaimExtent(extent),
    close: () => baseDisk.close(),
  }
  const { root, file, watcher } = await openSyncedDiskFile(disk)

  let frame = 0
  let pendingSync: Promise<unknown> | undefined
  const count = await file.writeFramed(async () => {
    if (frame === 1) {
      holdPublish = true
      pendingSync = root.sync()
      await publishStarted
    }
    if (frame === 2) return undefined
    return Uint8Array.of(++frame)
  })
  expect(count).toBe(2)
  releasePublish?.()
  await pendingSync
  await root.mkdir("end")

  const seen: string[] = []
  const decoder = new TextDecoder()
  while (true) {
    const batch = await watcher.next()
    if (batch.done) throw new Error("Unexpected end of watch stream")
    if (batch.value.kind === "durable") {
      seen.push(`durable=${batch.value.receipt.throughMutation}`)
      continue
    }
    if (batch.value.kind !== "changes") throw new Error("Expected changes or durable")
    const entries = batch.value.changes.map((c) => `${c.kind} ${decoder.decode(c.path)}`)
    if (entries.includes("create end")) break
    seen.push(`mut=${batch.value.mutation} [${entries.join(", ")}]`)
  }
  expect(seen).toEqual(["mut=2 [modify before]", "mut=3 [modify before]", "durable=2"])
})
