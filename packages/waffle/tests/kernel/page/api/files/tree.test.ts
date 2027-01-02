/** Listing, looking up, moving and removing files. */
import { requiredVolumes } from "../../../core/volume-calls.ts"
import { afterAll, afterEach, expect, test } from "bun:test"
import { Errno } from "../../../../../vfs/errno.ts"
import { fileNow } from "../../../../../store/clock.ts"
import { FileSystem } from "../../../../../kernel/abi/file-calls.ts"
import { onceAfter, onceBefore } from "./around.ts"
import { Disk, errnoOf, fileRuntime, type FileRuntime, type Wanted } from "./file-runtime.ts"
import { chooseForFile } from "../../../scene.ts"

await chooseForFile(afterAll)

let made: FileRuntime | undefined
async function start(wanted: Wanted = {}): Promise<FileRuntime> {
  made = await fileRuntime(wanted)
  await made.runtime.filesystem.ready()
  return made
}
afterEach(async () => {
  const last = made
  made = undefined
  await last?.runtime.dispose()
  expect(last?.open() ?? 0).toBe(0)
})

test("a listing goes level by level and has everything that is no directory", async () => {
  const { filesystem, beside } = await start()
  for (const path of ["b/deep/1", "a/2", "3"]) await filesystem.writeFile(`/work/${path}`, "x")
  beside.root.symlink("/work/b", "/work/link")
  const all = ["/work/3", "/work/link", "/work/a/2", "/work/b/deep/1"]
  expect((await filesystem.listFiles("/work")).toSorted()).toEqual(all.toSorted())
  expect((await filesystem.listFiles("/work")).at(-1)).toBe("/work/b/deep/1")
  expect(await filesystem.listFiles("/work/b/")).toEqual(["/work/b/deep/1"])
  expect(await filesystem.listFiles("/work/link")).toEqual(["/work/link/deep/1"])
  expect(await filesystem.listFiles("/missing")).toEqual([])
  const whole = await filesystem.listFiles()
  for (const path of [...all, "/dev/null", "/proc/meminfo"]) expect(whole).toContain(path)
  expect(await errnoOf(filesystem.listFiles("/work/3"))).toBe(Errno.ENOTDIR)
})
test("a lookup tells what a directory has, as a lookup of each does", async () => {
  const { filesystem, beside } = await start({ disk: Disk.FORGETFUL })
  await filesystem.writeFile("/work/file", "x")
  await filesystem.mkdirp("/work/dir/inner")
  beside.root.symlink("file", "/work/link")
  const found = await filesystem.lookup("/work")
  if (found?.kind !== "dir") throw new Error("not a directory")
  expect(Array.from(found.children.keys())).toEqual(["file", "dir", "link"])
  for (const [name, child] of found.children) {
    const own = (await filesystem.lookup(`/work/${name}`))!
    if (own.kind === "dir") {
      const { children, ...rest } = own
      expect(Array.from(children.keys())).toEqual(["inner"])
      expect(child).toEqual(rest)
    } else expect(child).toEqual(own)
  }
  expect(await filesystem.lookup("/work/link")).toMatchObject({ kind: "symlink", target: "file" })
  expect(await filesystem.lookup("/work/missing")).toBeUndefined()
  expect(await filesystem.lookup("/dev/null")).toMatchObject({ kind: "file" })
  const devices = await filesystem.lookup("/dev")
  expect(devices?.kind === "dir" && devices.children.get("null")).toMatchObject({ kind: "file" })
})
test("a lookup is of one directory, whatever happens to its names meanwhile", async () => {
  const { filesystem, files, beside } = await start()
  await filesystem.writeFile("/work/dir/gone", "x")
  await filesystem.writeFile("/work/dir/kept", "x")
  await filesystem.writeFile("/work/dir/replaced", "x")
  const { root } = beside
  onceAfter(files, "readdir", () => {
    expect(root.unlink("/work/dir/gone")).toBe(0)
    expect(root.unlink("/work/dir/replaced")).toBe(0)
    root.put("/work/dir/replaced", new Uint8Array(1))
    expect(root.rename("/work/dir", "/work/moved")).toBe(0)
    root.symlink("/work", "/work/dir")
  })
  const found = await filesystem.lookup("/work/dir")
  if (found?.kind !== "dir") throw new Error("not a directory")
  expect(Array.from(found.children.keys())).toEqual(["kept"])
  expect(found.children.get("kept")).toEqual((await filesystem.lookup("/work/moved/kept"))!)
  expect(await filesystem.lookup("/work/dir")).toMatchObject({ kind: "symlink", target: "/work" })
})
test("a directory that becomes a link between two steps is looked up as that link", async () => {
  const { filesystem, files, beside } = await start()
  await filesystem.mkdirp("/work/dir")
  const { root } = beside
  onceBefore(files, "open", () => {
    expect(root.rmdir("/work/dir")).toBe(0)
    root.symlink("/work", "/work/dir")
  })
  expect(await filesystem.lookup("/work/dir")).toMatchObject({ kind: "symlink", target: "/work" })
})
test("long directories and long paths", async () => {
  const { filesystem } = await start({ pages: 4096 })
  const count = 1000
  await Promise.all(
    Array.from({ length: count }, (_, at) => filesystem.writeFile(`/work/many/${at}`, "")),
  )
  const found = await filesystem.lookup("/work/many")
  expect(found?.kind === "dir" && found.children.size).toBe(count)
  expect(await filesystem.listFiles("/work/many")).toHaveLength(count)
  const longest = `/${"n".repeat(255)}`.repeat(15)
  await filesystem.writeFile(`${longest}/file`, "x")
  expect((await filesystem.resolvePath(`${longest}/file`))?.path).toBe(`${longest}/file`)
  expect(await filesystem.listFiles(`/${"n".repeat(255)}`)).toEqual([`${longest}/file`])
  expect(await errnoOf(filesystem.stat(longest.repeat(2)))).toBe(Errno.ENAMETOOLONG)
})
test("stat says what a program sees", async () => {
  const { filesystem, beside } = await start()
  const before = fileNow()
  await filesystem.writeFile("/work/file", "12345", { mode: 0o640 })
  beside.root.symlink("file", "/work/link")
  const stat = (await filesystem.stat("/work/link"))!
  expect(stat).toMatchObject({ kind: "file", size: 5, mode: 0o640, nlink: 1 })
  expect(stat.dev).toBe(FileSystem.FILES)
  for (const time of [stat.atime, stat.mtime, stat.ctime]) {
    expect(time).toBeGreaterThanOrEqual(before)
    expect(time).toBeLessThanOrEqual(Date.now())
  }
  const link = await filesystem.stat("/work/link", { follow: false })
  expect(link).toMatchObject({ kind: "symlink", target: "file" })
  expect(stat).not.toHaveProperty("target")
  expect((await filesystem.stat("/dev"))!.dev).not.toBe(stat.dev)
  expect(await filesystem.stat("/work/missing")).toBeUndefined()
  expect(await errnoOf(filesystem.stat("/work/file/x"))).toBe(Errno.ENOTDIR)
})
test("a path resolves to the name that a file really has", async () => {
  const { filesystem, beside } = await start()
  await filesystem.writeFile("/work/real/file", "x")
  beside.root.symlink("/work/real", "/work/short")
  beside.root.symlink("file", "/work/real/link")
  const where = async (path: string): Promise<string | undefined> =>
    (await filesystem.resolvePath(path))?.path
  expect(await where("/work/short/../real/./file")).toBe("/work/real/file")
  expect(await where("/work/short/file")).toBe("/work/real/file")
  expect(await filesystem.resolvePath("/work/short/link")).toEqual({
    path: "/work/real/link",
    kind: "symlink",
    target: "file",
  })
  expect(await filesystem.resolvePath("/work/short")).toMatchObject({ path: "/work/short" })
  expect(await filesystem.resolvePath("/work/short/")).toEqual({ path: "/work/real", kind: "dir" })
  expect(await where("/")).toBe("/")
  expect(await where("/work/..")).toBe("/")
  expect(await where("/work/missing")).toBeUndefined()
  expect(await where("/work/missing/..")).toBeUndefined()
  expect(await errnoOf(filesystem.resolvePath("work"))).toBe(Errno.EINVAL)
})

test("a tree goes away with all that is in it, and links in it lead nowhere", async () => {
  const { filesystem, beside } = await start({ disk: Disk.FORGETFUL })
  await filesystem.writeFile("/work/kept/file", "x")
  for (let turn = 0; turn < 40; turn++)
    await filesystem.writeFile(`/work/tree/${turn % 5}/${turn % 3}/${turn}`, "x")
  beside.root.symlink("/work/kept", "/work/tree/1/link")
  expect(await filesystem.remove("/work/tree/")).toBe(true)
  expect(await filesystem.remove("/work/tree")).toBe(false)
  expect(await filesystem.listFiles("/work")).toEqual(["/work/kept/file"])
})
test("what cannot go away says why, and nothing of it goes", async () => {
  const { filesystem, beside } = await start()
  await filesystem.writeFile("/work/tree/file", "x")
  await filesystem.mkdirp("/work/tree/mount")
  beside.root.mount("/work/tree/mount")
  beside.root.symlink("tree", "/work/link")
  const cases: readonly (readonly [string, number])[] = [
    ["/", Errno.EBUSY],
    ["/work", Errno.EBUSY],
    ["/work/tree", Errno.EBUSY],
    ["/work/tree/mount", Errno.EBUSY],
    ["/work/tree/.", Errno.EINVAL],
    ["/work/tree/mount/..", Errno.ENOTEMPTY],
    ["/work/tree/file/", Errno.ENOTDIR],
    ["/work/link/", Errno.ENOTDIR],
  ]
  await filesystem.mkdirp("/work/plain/inner")
  for (const [path, errno] of cases)
    expect([path, await errnoOf(filesystem.remove(path))]).toEqual([path, errno])
  expect(await errnoOf(filesystem.remove("/work/plain/inner/.."))).toBe(Errno.ENOTEMPTY)
  expect(await filesystem.listFiles("/work")).toEqual(["/work/link", "/work/tree/file"])
  expect(await filesystem.remove("/work/link")).toBe(true)
  expect(await filesystem.stat("/work/tree/file")).toBeDefined()
})
test("nothing of a tree goes as long as a folder of the computer is mounted in it", async () => {
  const { filesystem, beside } = await start()
  const volumes = requiredVolumes(beside.world)
  await filesystem.writeFile("/work/tree/file", "x")
  await filesystem.mkdirp("/work/tree/inner/folder")
  expect(volumes.mount("/work/tree/inner/folder", { outside: true })).toBeGreaterThan(0)
  for (const path of ["/work/tree", "/work/tree/inner"])
    expect([path, await errnoOf(filesystem.remove(path))]).toEqual([path, Errno.EBUSY])
  expect(await filesystem.stat("/work/tree/file")).toBeDefined()
  expect(volumes.unmount("/work/tree/inner/folder")).toBe(0)
  expect(await filesystem.remove("/work/tree")).toBe(true)
})
test("a file moves into a directory that is made for it", async () => {
  const { filesystem } = await start()
  await filesystem.writeFile("/work/one", "1")
  await filesystem.writeFile("/work/two", "2")
  await filesystem.move("/work/one", "/work/new/dir/one")
  await filesystem.move("/work/two", "/work/new/dir/one")
  expect(await filesystem.listFiles("/work")).toEqual(["/work/new/dir/one"])
  expect(await filesystem.readText("/work/new/dir/one")).toBe("2")
  expect(await errnoOf(filesystem.move("/work/gone", "/work/fresh/x"))).toBe(Errno.ENOENT)
  expect(await filesystem.stat("/work/fresh")).toBeUndefined()
  expect(await errnoOf(filesystem.move("/work/new", "/work/new/dir/x"))).toBe(Errno.EINVAL)
  await filesystem.move("/work/new/dir", "/work/dir")
  expect(await filesystem.listFiles("/work")).toEqual(["/work/dir/one"])
})
test("modes change through links, and special bits only where they mean something", async () => {
  const { filesystem, beside } = await start()
  await filesystem.writeFile("/work/file", "x")
  beside.root.symlink("file", "/work/link")
  await filesystem.chmod("/work/link", 0o711)
  expect((await filesystem.stat("/work/file"))?.mode).toBe(0o711)
  await filesystem.chmod("/work", 0o1777)
  expect((await filesystem.stat("/work"))?.mode).toBe(0o1777)
  for (const [path, mode] of [
    ["/work/file", 0o1644],
    ["/work/file", 0o4755],
    ["/work", 0o2755],
  ] as const)
    expect(await errnoOf(filesystem.chmod(path, mode))).toBe(Errno.ENOTSUP)
  expect(await errnoOf(filesystem.chmod("/work/missing", 0o644))).toBe(Errno.ENOENT)
})
test("directories are made with all they are in, and one that is there is fine", async () => {
  const { filesystem, beside } = await start()
  await filesystem.writeFile("/work/file", "x")
  beside.root.symlink("/work/a", "/work/link")
  await filesystem.mkdirp("/work/a/b/c/")
  await Promise.all(["/work/link/d", "/work/a/d", "/work/a/b", "/"].map(filesystem.mkdirp))
  expect(beside.root.isThere("/work/a/d")).toBe(true)
  expect(await errnoOf(filesystem.mkdirp("/work/file"))).toBe(Errno.EEXIST)
  expect(await errnoOf(filesystem.mkdirp("/work/file/x"))).toBe(Errno.ENOTDIR)
  expect(await errnoOf(filesystem.mkdirp("/work/none/../x"))).toBe(Errno.ENOENT)
  expect(await filesystem.stat("/work/none")).toBeUndefined()
})
test("no directory is made where a link leads nowhere or to a file", async () => {
  const { filesystem, beside } = await start()
  await filesystem.writeFile("/work/file", "x")
  beside.root.symlink("nowhere", "/work/lost")
  beside.root.symlink("file", "/work/link")
  expect(await errnoOf(filesystem.mkdirp("/work/lost"))).toBe(Errno.ENOENT)
  expect(await errnoOf(filesystem.mkdirp("/work/lost/x"))).toBe(Errno.ENOENT)
  expect(await errnoOf(filesystem.mkdirp("/work/link"))).toBe(Errno.ENOTDIR)
  expect(await errnoOf(filesystem.mkdirp("/work/link/x"))).toBe(Errno.ENOTDIR)
  expect(await errnoOf(filesystem.move("/work/file", "/work/file/x"))).toBe(Errno.ENOTDIR)
  expect(await filesystem.listFiles("/work")).toEqual(["/work/file", "/work/lost", "/work/link"])
})
