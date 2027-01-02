import { afterAll, afterEach, expect, test } from "bun:test"
import { Errno } from "../../../../../vfs/errno.ts"
import { chooseForFile } from "../../../scene.ts"
import { beforeUnlink } from "../../after-look.ts"
import { errnoOf } from "../files/file-runtime.ts"
import { bytesOf, endAll, names, read, start, write } from "./product.ts"

await chooseForFile(afterAll)
afterEach(endAll)

test("guarded removal empties the selected tree without following links", async () => {
  const { filesystem } = await start()
  const root = await filesystem.root("/work")
  await root.mkdir("dir/nested", { recursive: true })
  await write(root, "outside", "kept")
  await root.symlink("../../outside", "dir/nested/link")
  await write(root, "dir/nested/file", "gone")
  const { version } = await root.stat("dir")
  const options = { recursive: true, ifVersion: version }
  expect(await root.unlink("dir", options)).toBe(true)
  expect(await root.unlink("dir", options)).toBe(false)
  expect(await read(root, "outside")).toBe("kept")
})

test("a directory replaced before the call and its children stay put", async () => {
  const { filesystem } = await start()
  const root = await filesystem.root("/work")
  await root.mkdir("dir")
  const { version } = await root.stat("dir")
  await root.rename("dir", "moved")
  await root.mkdir("dir")
  await write(root, "dir/new", "kept")
  const result = root.unlink("dir", { recursive: true, ifVersion: version })
  expect(await errnoOf(result)).toBe(Errno.ESTALE)
  expect(await names(root, "dir")).toEqual(["new"])
})

test("a replacement survives a swap during the first child removal", async () => {
  const { filesystem, files, beside } = await start()
  const root = await filesystem.root("/work")
  await root.mkdir("dir")
  await root.mkdir("other")
  await write(root, "dir/old", "gone")
  await write(root, "other/new", "kept")
  const { version } = await root.stat("dir")
  beforeUnlink(files, () => {
    expect(beside.root.rename("/work/dir", "/work/moved")).toBe(0)
    expect(beside.root.rename("/work/other", "/work/dir")).toBe(0)
  })
  const result = root.unlink("dir", { recursive: true, ifVersion: version })
  expect(await errnoOf(result)).toBe(Errno.ESTALE)
  expect(await read(root, "dir/new")).toBe("kept")
})

test("recursive removal also protects a file changed after lookup", async () => {
  const { filesystem, files, beside } = await start()
  await filesystem.writeFile("/work/note", "old")
  const root = await filesystem.root("/work")
  const { version } = await root.stat("note")
  beforeUnlink(files, () => {
    expect(beside.user.write("/work/note", bytesOf("new"))).toBe(3)
  })
  const result = root.unlink("note", { recursive: true, ifVersion: version })
  expect(await errnoOf(result)).toBe(Errno.ESTALE)
  expect(await read(root, "note")).toBe("new")
})
