/** `writeFile` and `readFile` of the page where a program's rights, links and limits count. */
import { afterEach, expect, test } from "bun:test"
import { FileSizeLimitError } from "../../../kernel/page/types/files.ts"
import { Errno } from "../../../vfs/errno.ts"
import { errnoOf } from "../../kernel/page/api/files/file-runtime.ts"
import { bytesOf, endAll, names, start } from "../../kernel/page/api/rooted/product.ts"
import { Heard } from "./heard.ts"

afterEach(endAll)

test("an overwritten file stays the same file, and a watch hears of one change", async () => {
  const { filesystem } = await start()
  await filesystem.writeFile("/work/in/doc", "v1")
  const before = await filesystem.lookup("/work/in/doc")
  const heard = await Heard.on(filesystem, "/work/in")
  await filesystem.writeFile("/work/in/doc", "v2")
  expect(await heard.untilMark()).toEqual(["change doc"])
  expect((await filesystem.lookup("/work/in/doc"))?.ino).toBe(before!.ino)
  expect(await filesystem.readText("/work/in/doc")).toBe("v2")
  await heard.close()
})
test("nothing is made for a link that leads into a directory that isn't there", async () => {
  const { filesystem } = await start()
  const root = await filesystem.root("/work")
  await root.symlink("missing/file", "link")
  expect(await errnoOf(filesystem.writeFile("/work/link", "x"))).toBe(Errno.ENOENT)
  expect(await filesystem.lookup("/work/missing")).toBeUndefined()
  expect(new TextDecoder().decode(await root.readlink("link"))).toBe("missing/file")
})
test("a file's own mode says whether it can be written, and not its directory's", async () => {
  const { filesystem } = await start()
  await filesystem.writeFile("/work/shut/file", "one")
  await filesystem.writeFile("/work/open/fixed", "one")
  await filesystem.chmod("/work/shut", 0o555)
  await filesystem.chmod("/work/open/fixed", 0o444)
  const ifContent = bytesOf("one")
  await filesystem.writeFile("/work/shut/file", "two", { ifContent })
  expect(await filesystem.readText("/work/shut/file")).toBe("two")
  await filesystem.writeFile("/work/shut/file", "three")
  expect(await filesystem.readText("/work/shut/file")).toBe("three")
  for (const options of [{}, { ifContent }])
    expect(await errnoOf(filesystem.writeFile("/work/open/fixed", "two", options))).toBe(
      Errno.EACCES,
    )
  expect(await filesystem.readText("/work/open/fixed")).toBe("one")
})
test("a file's name with a slash at the end is no file, and no contents are as expected there", async () => {
  const { filesystem } = await start()
  await filesystem.writeFile("/work/file", "one")
  const root = await filesystem.root("/work")
  await root.symlink("/work/file/", "link")
  const ifContent = bytesOf("one")
  for (const path of ["/work/file/", "/work/link"]) {
    expect([path, await errnoOf(filesystem.writeFile(path, "two"))]).toEqual([path, Errno.EISDIR])
    const change = filesystem.writeFile(path, "two", { ifContent })
    expect([path, await errnoOf(change)]).toEqual([path, Errno.EAGAIN])
  }
  expect(await filesystem.readText("/work/file")).toBe("one")
})
test("a link gets no name that ends in a slash, as on Linux", async () => {
  const { filesystem } = await start()
  await filesystem.writeFile("/work/file", "x")
  const root = await filesystem.root("/work")
  await root.mkdir("dir")
  await root.symlink("nowhere", "dangling")
  const calls = [
    (path: string) => root.symlink("target", path),
    (path: string) => root.link("file", path),
  ]
  for (const call of calls) {
    for (const path of ["file/", "dir/", "dangling/", "file//"])
      expect([path, await errnoOf(call(path))]).toEqual([path, Errno.EEXIST])
    expect(await errnoOf(call("new/"))).toBe(Errno.ENOENT)
    expect(await errnoOf(call("file/x/"))).toBe(Errno.ENOTDIR)
  }
  expect(await names(root, ".")).toEqual(["dangling", "dir", "file"])
})
test("a limit counts what the file has now, and says so in its error", async () => {
  const { filesystem } = await start()
  await filesystem.writeFile("/work/file", "1234")
  expect(await filesystem.readText("/work/file", { maxBytes: 4 })).toBe("1234")
  await filesystem.writeFile("/work/file", "12345")
  for (const read of [
    filesystem.readFile("/work/file", { maxBytes: 4 }),
    filesystem.readText("/work/file", { maxBytes: 4 }),
  ]) {
    const error = await read.catch((reason: unknown) => reason)
    expect(error).toBeInstanceOf(FileSizeLimitError)
    expect(error).toMatchObject({ code: "FILE_SIZE_LIMIT_EXCEEDED", size: 5, maxBytes: 4 })
  }
  const endless = filesystem.readFile("/work/file", { maxBytes: Infinity })
  await expect(endless).rejects.toBeInstanceOf(RangeError)
})
