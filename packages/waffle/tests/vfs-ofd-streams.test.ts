import { afterEach, expect, test } from "bun:test"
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
