/** What a product does with a folder of the system: files, links and directories in it. */
import { afterAll, afterEach, expect, test } from "bun:test"
import { Errno } from "../../../../../vfs/errno.ts"
import type { RootedFilesystem } from "../../../../../kernel/page/types/rooted.ts"
import { errnoOf, fileRuntime, type FileRuntime } from "../files/file-runtime.ts"
import { chooseForFile } from "../../../scene.ts"

await chooseForFile(afterAll)

const bytesOf = (text: string): Uint8Array<ArrayBuffer> => new TextEncoder().encode(text)
const textOf = (bytes: Uint8Array): string => new TextDecoder().decode(bytes)

let made: FileRuntime | undefined
afterEach(async () => {
  const last = made
  made = undefined
  await last?.runtime.dispose()
  expect(last?.open() ?? 0).toBe(0)
})
async function start(): Promise<FileRuntime["filesystem"]> {
  made = await fileRuntime()
  await made.filesystem.ready()
  return made.filesystem
}
async function names(root: RootedFilesystem, path: string): Promise<string[]> {
  const all: string[] = []
  for await (const page of root.readdir(path)) all.push(...page.map(({ name }) => textOf(name)))
  return all.toSorted()
}

test("a product keeps a system in a folder", async () => {
  const filesystem = await start()
  const root = await filesystem.root("/")
  await root.mkdir("system/images", { recursive: true })
  const system = await filesystem.root("/system")
  const file = await system.open("images/one", { access: "write", create: true, mode: 0o600 })
  expect(await file.write(bytesOf("hello "))).toBe(6)
  expect(await file.write(bytesOf("world"))).toBe(5)
  await file.close()
  expect(textOf((await system.readFile("images/one")).bytes)).toBe("hello world")
  const stat = await system.stat("images/one")
  expect(stat).toMatchObject({ kind: "file", size: 11n, mode: 0o600, uid: 0, gid: 0, nlink: 1n })
  await system.symlink("images/one", "current")
  expect(textOf(await system.readlink("current"))).toBe("images/one")
  expect((await system.stat("current", { follow: false })).kind).toBe("symlink")
  await system.rename("images/one", "images/two", { noReplace: true })
  expect(await errnoOf(system.stat("current"))).toBe(Errno.ENOENT)
  await system.link("images/two", "images/three")
  expect(await names(system, "images")).toEqual(["three", "two"])
  expect(await system.unlink("images/two")).toBe(true)
  expect(await system.unlink("images/two")).toBe(false)
  expect(await system.unlink("images", { recursive: true })).toBe(true)
  expect(await names(system, ".")).toEqual(["current"])
  await system.close()
  expect(await errnoOf(system.stat("."))).toBe(Errno.EBADF)
})
test("a file is no folder", async () => {
  const filesystem = await start()
  await filesystem.writeFile("/file", "x")
  expect(await errnoOf(filesystem.root("/file"))).toBe(Errno.ENOENT)
})
test("a time that nobody says stays as it is", async () => {
  const filesystem = await start()
  await filesystem.writeFile("/file", "x")
  const root = await filesystem.root("/")
  const [atimeNs, mtimeNs, later] = [1_000_000_001n, 2_000_000_002n, 3_000_000_003n]
  await root.setTimes("file", { atimeNs, mtimeNs })
  await root.setTimes("file", { mtimeNs: later })
  expect(await root.stat("file")).toMatchObject({ atimeNs, mtimeNs: later })
  await root.setTimes("file", { atimeNs: later })
  expect(await root.stat("file")).toMatchObject({ atimeNs: later, mtimeNs: later })
})
test("a directory says what each thing in it is", async () => {
  const filesystem = await start()
  const root = await filesystem.root("/")
  await root.mkdir("all/directory", { recursive: true })
  await root.symlink("none", "all/symlink")
  await filesystem.writeFile("/all/file", "x")
  expect(made!.beside.root.mkfifo("/all/fifo", 0o600)).toBe(0)
  const kinds: [string, string][] = []
  for await (const page of root.readdir("all"))
    kinds.push(...page.map(({ name, kind }): [string, string] => [textOf(name), kind]))
  expect(kinds).toHaveLength(4)
  for (const [name, kind] of kinds) expect(kind).toBe(name)
})
test("a link gets no name with a slash at the end, and the error says what Linux says", async () => {
  const filesystem = await start()
  await filesystem.writeFile("/work/file", "x")
  const root = await filesystem.root("/work")
  await root.mkdir("dir")
  await root.symlink("nowhere", "dangling")
  await root.symlink("file", "to-file")
  const calls = [
    (path: string) => root.symlink("target", path),
    (path: string) => root.link("file", path),
    // A directory gets no second name, but that comes after the look at the name.
    (path: string) => root.link("dir", path),
  ]
  for (const call of calls) {
    for (const path of ["file/", "file//", "dir/", "dangling/", "to-file/"])
      expect([path, await errnoOf(call(path))]).toEqual([path, Errno.EEXIST])
    for (const path of ["new/", "none/new/"])
      expect([path, await errnoOf(call(path))]).toEqual([path, Errno.ENOENT])
    expect(await errnoOf(call("file/new/"))).toBe(Errno.ENOTDIR)
  }
  expect(await errnoOf(root.link("missing", "file/"))).toBe(Errno.ENOENT)
  expect(await errnoOf(root.link("file/", "new"))).toBe(Errno.ENOTDIR)
  expect(await names(root, ".")).toEqual(["dangling", "dir", "file", "to-file"])
})
