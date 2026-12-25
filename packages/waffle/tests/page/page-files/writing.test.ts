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
/** Both ask for a directory where a file is. */
const FILE_AS_DIRECTORY = ["/work/file/", "/work/link"]
async function slashed() {
  const { filesystem } = await start()
  await filesystem.writeFile("/work/file", "one")
  const root = await filesystem.root("/work")
  await root.symlink("/work/file/", "link")
  return { filesystem, ifContent: bytesOf("one") }
}
test("a file's name with a slash at the end asks for a directory, and nothing is written", async () => {
  const { filesystem, ifContent } = await slashed()
  for (const path of FILE_AS_DIRECTORY) {
    expect([path, await errnoOf(filesystem.writeFile(path, "two"))]).toEqual([path, Errno.EISDIR])
    const change = await errnoOf(filesystem.writeFile(path, "two", { ifContent }))
    expect([path, typeof change]).toEqual([path, "number"])
  }
  expect(await filesystem.readText("/work/file")).toBe("one")
})
// Only the link does. The path itself is `ENOTDIR`.
test.failing("such a name has no contents that somebody could expect", async () => {
  const { filesystem, ifContent } = await slashed()
  for (const path of FILE_AS_DIRECTORY)
    expect([path, await errnoOf(filesystem.writeFile(path, "two", { ifContent }))]).toEqual([
      path,
      Errno.EAGAIN,
    ])
})
const SLASHED = ["file/", "dir/", "dangling/", "file//"]
/** How to make a link in a folder with a file, a directory and a link that leads nowhere. */
async function linking() {
  const { filesystem } = await start()
  await filesystem.writeFile("/work/file", "x")
  const root = await filesystem.root("/work")
  await root.mkdir("dir")
  await root.symlink("nowhere", "dangling")
  const calls = [
    (path: string) => root.symlink("target", path),
    (path: string) => root.link("file", path),
  ]
  return { root, calls }
}
test("a link gets no name that ends in a slash", async () => {
  const { root, calls } = await linking()
  for (const call of calls)
    for (const path of SLASHED.concat("new/", "file/x/"))
      expect([path, typeof (await errnoOf(call(path)))]).toEqual([path, "number"])
  expect(await names(root, ".")).toEqual(["dangling", "dir", "file"])
})
// Each of them says `ENOTDIR`.
test.failing("such a name says what Linux says: whether something has it already", async () => {
  const { calls } = await linking()
  for (const call of calls) {
    for (const path of SLASHED)
      expect([path, await errnoOf(call(path))]).toEqual([path, Errno.EEXIST])
    expect(await errnoOf(call("new/"))).toBe(Errno.ENOENT)
    expect(await errnoOf(call("file/x/"))).toBe(Errno.ENOTDIR)
  }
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
