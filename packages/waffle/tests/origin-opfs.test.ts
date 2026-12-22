import { expect, test } from "bun:test"
import { OpfsClient } from "../../../tools/waffle-sim/origin/opfs-handles.ts"
import { FakeOpfsDirectory } from "../../../tools/waffle-sim/origin/opfs.ts"
import { Origin } from "../../../tools/waffle-sim/origin/origin.ts"
import { OriginTaskKind } from "../../../tools/waffle-sim/origin/tasks.ts"
import { HeldTasks } from "./fixtures/held-tasks.ts"

const PATH = "disks/volume/meta"

/** Open the file at `PATH` through `root`. */
async function openMeta(root: FakeOpfsDirectory) {
  const disks = await root.getDirectoryHandle("disks", { create: true })
  const volume = await disks.getDirectoryHandle("volume", { create: true })
  const file = await volume.getFileHandle("meta", { create: true })
  return file.createSyncAccessHandle()
}

const nameOf = (promise: Promise<unknown>) =>
  promise.then(
    () => "resolved",
    (error: unknown) => (error as DOMException).name,
  )

test("a sync handle belongs to the client whose root handle it was opened through", async () => {
  const opfs = new FakeOpfsDirectory()
  const [a, b] = [new OpfsClient("a"), new OpfsClient("b")]
  const handle = await openMeta(opfs.handle(a))
  expect([a.holding, b.holding]).toEqual([true, false])
  expect(b.stop()).toEqual([])
  expect(await nameOf(openMeta(opfs.handle(b)))).toBe("NoModificationAllowedError")
  handle.close()
  expect(a.holding).toBe(false)
  await openMeta(opfs.handle(b))
  expect([a.holding, b.holding]).toEqual([false, true])
})

test("every client's handles reach the same entries", async () => {
  const opfs = new FakeOpfsDirectory()
  const [a, b] = [opfs.handle(new OpfsClient("a")), opfs.handle(new OpfsClient("b"))]
  const made = await a.getDirectoryHandle("disks", { create: true })
  const found = await b.getDirectoryHandle("disks")
  expect(await made.isSameEntry(found)).toBe(true)
  const file = await made.getFileHandle("f", { create: true })
  const handle = await file.createSyncAccessHandle()
  handle.write(new Uint8Array([1, 2]))
  expect(await (await (await found.getFileHandle("f")).getFile()).bytes()).toEqual(
    new Uint8Array([1, 2]),
  )
  handle.close()
  await b.removeEntry("disks", { recursive: true })
  expect(await nameOf(made.getFileHandle("f"))).toBe("NotFoundError")
})

test("a stopped client's file stays held, however often it is checked, until its unlock runs", async () => {
  const held: string[] = []
  const tasks = new HeldTasks()
  const { opfs } = new Origin(tasks, { onHeld: (path) => held.push(path) })
  const worker = new OpfsClient("worker")
  await openMeta(opfs.handle(worker))
  worker.exit(tasks)
  expect(worker.holding).toBe(false)
  expect(tasks.waiting.map(({ client, why }) => [client, why])).toEqual([
    ["worker", OriginTaskKind.Unlock],
  ])
  const page = opfs.handle(new OpfsClient("page"))
  for (let check = 0; check < 5; check++) {
    expect(await nameOf(openMeta(page))).toBe("NoModificationAllowedError")
    expect(await nameOf(page.removeEntry("disks", { recursive: true }))).toBe(
      "NoModificationAllowedError",
    )
  }
  expect(held).toEqual(Array.from({ length: 10 }, () => PATH))
  tasks.run("worker")
  await page.removeEntry("disks", { recursive: true })
  expect(opfs.hasDirectory("disks")).toBe(false)
})

test("each file of a stopped client is freed on its own", async () => {
  const opfs = new FakeOpfsDirectory()
  const worker = new OpfsClient("worker")
  const root = opfs.handle(worker)
  for (const name of ["one", "two"])
    await (await root.getFileHandle(name, { create: true })).createSyncAccessHandle()
  const [one, two] = worker.stop()
  expect([one!.path, two!.path]).toEqual(["one", "two"])
  two!.free()
  expect(await nameOf(opfs.removeEntry("one"))).toBe("NoModificationAllowedError")
  await opfs.removeEntry("two")
  one!.free()
  await opfs.removeEntry("one")
})

test("an unlock frees only the handle it was for", async () => {
  const opfs = new FakeOpfsDirectory()
  const worker = new OpfsClient("worker")
  await openMeta(opfs.handle(worker))
  const [unlock] = worker.stop()
  unlock!.free()
  await openMeta(opfs.handle(new OpfsClient("next")))
  // Run again, or late, it must not take the file from the handle that has it now.
  unlock!.free()
  expect(await nameOf(openMeta(opfs))).toBe("NoModificationAllowedError")
})

test("a client's handle from before a clear reaches nothing after it", async () => {
  const origin = new Origin()
  const worker = new OpfsClient("worker")
  const root = origin.opfs.handle(worker)
  const disks = await root.getDirectoryHandle("disks", { create: true })
  origin.clearSiteData()
  expect(await nameOf(root.getDirectoryHandle("disks"))).toBe("NotFoundError")
  expect(await nameOf(disks.getFileHandle("f"))).toBe("NotFoundError")
  expect(origin.opfs.originBroken).toBe(false)
  await openMeta(origin.opfs.handle(worker))
  expect(worker.holding).toBe(true)
})

test("a slow lookup and a slow open take effect only once the disk answers", async () => {
  const [lookup, open] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()]
  const opfs = new FakeOpfsDirectory({
    onGetFile: () => lookup.promise,
    onOpenSyncAccessHandle: () => open.promise,
  })
  const worker = new OpfsClient("worker")
  const looking = opfs.handle(worker).getFileHandle("f", { create: true })
  expect(await nameOf(opfs.removeEntry("f"))).toBe("NotFoundError")
  lookup.resolve()
  const opening = (await looking).createSyncAccessHandle()
  expect(worker.holding).toBe(false)
  open.resolve()
  await opening
  expect(worker.holding).toBe(true)
  expect(await nameOf(opfs.removeEntry("f"))).toBe("NoModificationAllowedError")
})
