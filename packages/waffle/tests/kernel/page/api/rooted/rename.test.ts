import { afterAll, afterEach, expect, test } from "bun:test"
import { Errno } from "../../../../../vfs/errno.ts"
import { MemoryFile } from "../../../../store/memory-file.ts"
import { chooseForFile } from "../../../scene.ts"
import { beforeRename } from "../../after-look.ts"
import { Disk, errnoOf } from "../files/file-runtime.ts"
import { afterCrash, bytesOf, endAll, names, read, start, write } from "./product.ts"

await chooseForFile(afterAll)
afterEach(endAll)

test("a program edits the selected file between lookup and rename", async () => {
  const { filesystem, files, beside } = await start()
  await filesystem.writeFile("/work/note", "old")
  const root = await filesystem.root("/work")
  const { version } = await root.stat("note")
  beforeRename(files, () => {
    expect(beside.user.write("/work/note", bytesOf("new"))).toBe(3)
  })
  const move = root.rename("note", "saved", { ifVersion: version, noReplace: true })
  expect(await errnoOf(move)).toBe(Errno.ESTALE)
  expect(await read(root, "note")).toBe("new")
  expect(await errnoOf(root.stat("saved"))).toBe(Errno.ENOENT)
})

test("a stale folder move leaves the old and the new contents where they are", async () => {
  const { filesystem } = await start()
  const root = await filesystem.root("/work")
  await root.mkdir("photos")
  await write(root, "photos/original", "old")
  const { version } = await root.stat("photos")
  await root.rename("photos", "previous")
  await root.mkdir("photos")
  await write(root, "photos/new", "new")
  expect(await errnoOf(root.rename("photos", "trash", { ifVersion: version }))).toBe(Errno.ESTALE)
  expect(await names(root, "photos")).toEqual(["new"])
  expect(await names(root, "previous")).toEqual(["original"])
  const current = await root.stat("photos")
  const options = { ifVersion: current.version, noReplace: true }
  expect(await errnoOf(root.rename("photos", "previous", options))).toBe(Errno.EEXIST)
  await root.rename("photos", "trash", options)
  expect(await names(root, "trash")).toEqual(["new"])
})

test("a version belongs to one name, even for two names of the same file", async () => {
  const { filesystem } = await start()
  const root = await filesystem.root("/work")
  await write(root, "a", "some text")
  await root.link("a", "b")
  const { version } = await root.stat("a")
  expect(await errnoOf(root.rename("b", "c", { ifVersion: version }))).toBe(Errno.ESTALE)
  expect(await names(root, ".")).toEqual(["a", "b"])
  await root.rename("a", "c", { ifVersion: version })
  expect(await read(root, "c")).toBe("some text")
})

test("a guarded rename moves a link itself and survives a disk restart", async () => {
  const file = new MemoryFile()
  const { filesystem } = await start({ disk: Disk.CALM, file })
  const root = await filesystem.root("/work", { symlinks: "reject" })
  await write(root, "note", "mine")
  await root.symlink("note", "alias")
  const { version } = await root.stat("alias", { follow: false })
  const options = { ifVersion: version, noReplace: true }
  await root.rename("alias", "other", options)
  await root.sync()
  const fresh = await (await afterCrash(file)).filesystem.root("/work")
  expect(await errnoOf(fresh.rename("alias", "other", options))).toBe(Errno.ENOENT)
  expect(await fresh.readlink("other")).toEqual(bytesOf("note"))
  expect(await read(fresh, "note")).toBe("mine")
  expect(await errnoOf(fresh.stat("alias"))).toBe(Errno.ENOENT)
})

test("a folder version checks its own entries without freezing the files inside", async () => {
  const { filesystem } = await start()
  const root = await filesystem.root("/work")
  await root.mkdir("drafts")
  await write(root, "drafts/note", "first")
  const earlier = await root.stat("drafts")
  await root.mkdir("drafts/pictures")
  const move = (ifVersion: typeof earlier.version) =>
    root.rename("drafts", "saved", { ifVersion, noReplace: true })
  expect(await errnoOf(move(earlier.version))).toBe(Errno.ESTALE)
  expect(await names(root, "drafts")).toEqual(["note", "pictures"])
  expect(await errnoOf(root.stat("saved"))).toBe(Errno.ENOENT)

  const current = await root.stat("drafts")
  await write(root, "drafts/note", "second")
  await move(current.version)
  expect(await read(root, "saved/note")).toBe("second")
  expect(await names(root, "saved/pictures")).toEqual([])
})
