/** The page's own file calls with the core in Rust. TypeScript makes none of them, and what can't be is an error that says so. */
import { afterAll, afterEach, expect, test } from "bun:test"
import { Making, type Order } from "../../../kernel/core/making.ts"
import { Directories } from "../../../kernel/page/own/directories.ts"
import { PageStore } from "../../../kernel/page/own/store.ts"
import { Errno, isVfsErrnoError } from "../../../vfs/errno.ts"
import { SOURCE_WORDS } from "../../../kernel/tables/files.ts"
import { USER } from "../../../kernel/tables/layout.ts"
import { isInRust } from "../core/files.ts"
import { chooseForFile } from "../scene.ts"
import { machineOf, type TestMachine } from "./api/life/machine.ts"
import { InTypeScript } from "./in-typescript.ts"

await chooseForFile(afterAll)

const testInRust = test.skipIf(!isInRust())
const text = new TextEncoder()
const [OLD, NEW] = [text.encode("old"), text.encode("newer")]
/** More than one step writes. */
const LONG = new Uint8Array(3 * 256 * 1024 + 1).fill(7)
/** As many as a process can have, and some more. */
const TOO_MANY = 1100

const inTypeScript = new InTypeScript()
const ends: (() => Promise<void>)[] = []
afterEach(async () => {
  inTypeScript.end()
  for (const end of ends.splice(0)) await end()
})
/** A system in which programs can make names in `/tmp`, as in every real one. */
function withTmp(): TestMachine {
  const machine = machineOf()
  machine.beside.make([{ kind: Making.ATTRIBUTES, path: "/tmp", mode: 0o1777 }])
  return machine
}
const errnoOf = (work: Promise<unknown>): Promise<unknown> =>
  work.then(
    () => 0,
    (error: unknown) => (isVfsErrnoError(error) ? error.errno : error),
  )

testInRust("nothing that the page does with files is made in TypeScript", async () => {
  const { files, beside } = withTmp()
  beside.make([
    { kind: Making.DIRECTORY, path: "/proc" },
    { kind: Making.MOUNT, path: "/proc", mode: 0o755, pages: 0, isComputed: true },
  ])
  inTypeScript.watch(files)
  const { contents, tree, ways } = new PageStore(files)
  const directories = new Directories(files)
  ends.push(() => directories.end())

  await ways.makeDirs("/tmp/a/b")
  await contents.write("/tmp/a/b/file", LONG)
  await contents.write("/tmp/a/b/file", OLD)
  await contents.write("/etc/made", OLD)
  await contents.writeIf("/etc/made", OLD, NEW)
  expect(await contents.read("/etc/made")).toEqual(NEW)
  expect(await contents.removeIf("/etc/made", OLD)).toBe(false)
  expect(await contents.removeIf("/etc/made", NEW)).toBe(true)
  expect(((await contents.read("/proc/uptime")) as Uint8Array).length).toBeGreaterThan(0)

  expect(beside.user.symlink("a/b", "/tmp/link")).toBe(0)
  expect(await tree.find("/tmp/link", false)).toMatchObject({ target: "a/b" })
  expect((await tree.find("/tmp/link/file", true))?.stat.size).toBe(OLD.length)
  expect(Array.from((await tree.lookup("/tmp"))!.children!.keys())).toEqual(["a", "link"])
  expect((await tree.lookup("/proc"))!.children!.has("uptime")).toBe(true)
  expect(await tree.paths("/tmp")).toEqual(["/tmp/link", "/tmp/a/b/file"])
  expect((await tree.resolve("/tmp/link/file"))?.path).toBe("/tmp/a/b/file")
  expect((await tree.resolve("/proc/sys"))?.path).toBe("/proc/sys")
  expect(await tree.resolve("/tmp/none/file")).toBeUndefined()

  await tree.chmod("/tmp/a/b/file", 0o600)
  await tree.move("/tmp/a/b/file", "/tmp/c/file")
  const held = await directories.hold("/tmp/link")
  expect(await errnoOf(tree.remove("/tmp/a/."))).toBe(Errno.EINVAL)
  expect(await errnoOf(tree.remove("/proc/sys"))).toBe(Errno.EPERM)
  expect(await errnoOf(tree.remove("/proc"))).toBe(Errno.EBUSY)
  expect(await errnoOf(tree.remove("/"))).toBe(Errno.EBUSY)
  expect(await tree.remove("/tmp/a")).toBe(true)
  await directories.release(held)
  expect(beside.system.stat("/tmp/c/file")).toMatchObject({ uid: USER, mode: 0o600 })

  expect(inTypeScript.made()).toEqual([])
})
testInRust(
  "the page opens a file whose contents are elsewhere, and can write it anew",
  async () => {
    const { files, beside } = machineOf()
    const source = new Int32Array(SOURCE_WORDS).fill(7)
    const names = ["/tmp/read", "/tmp/written", "/tmp/emptied"]
    const late = (path: string, isOfImage: boolean): Order => ({
      kind: Making.LATER,
      path,
      mode: 0o644,
      size: LONG.length,
      source,
      isOfImage,
    })
    beside.make(names.map((path) => late(path, false)).concat(late("/bin/tool", true)))
    inTypeScript.watch(files)
    const { contents } = new PageStore(files)

    for (const path of ["/tmp/read", "/bin/tool"]) {
      const row = beside.world.rowOf(path)
      expect(await contents.read(path)).toMatchObject({ row, source, size: LONG.length })
    }
    expect(await errnoOf(contents.writeIf("/tmp/read", OLD, NEW))).toBe(Errno.EAGAIN)
    await contents.write("/tmp/written", OLD)
    expect(await contents.read("/tmp/written")).toEqual(OLD)
    await contents.write("/tmp/emptied", new Uint8Array(0))
    expect(await contents.read("/tmp/emptied")).toEqual(new Uint8Array(0))

    expect(inTypeScript.made()).toEqual([])
  },
)
test("a directory can go beside a volume whose place begins with the same letters", async () => {
  const { files, beside } = machineOf()
  const { tree, ways } = new PageStore(files)
  await ways.makeDirs("/tmp/data")
  beside.make([
    { kind: Making.DIRECTORY, path: "/tmp/data-of-others" },
    { kind: Making.MOUNT, path: "/tmp/data-of-others", mode: 0o755, pages: 1 },
  ])
  expect(await tree.remove("/tmp/data")).toBe(true)
  expect(await errnoOf(tree.remove("/tmp/data-of-others"))).toBe(Errno.EBUSY)
})
testInRust("a new file is the user's, wherever the page makes it", async () => {
  const { files, beside } = machineOf()
  const { contents, ways } = new PageStore(files)
  await contents.write("/etc/ours", OLD)
  await ways.makeDirs("/etc/folder")
  for (const path of ["/etc/ours", "/etc/folder"])
    expect(beside.system.stat(path)).toMatchObject({ uid: USER, gid: USER })
})
testInRust("a link that is another file by the second look is found as that", async () => {
  const { files, beside } = withTmp()
  const { tree } = new PageStore(files)
  expect(beside.user.symlink("none", "/tmp/name")).toBe(0)
  const inRust = files.inRust!
  const look = inRust.look.bind(inRust)
  inRust.look = (...given) => {
    inRust.look = look
    expect(beside.user.unlink("/tmp/name")).toBe(0)
    expect(beside.user.mkdir("/tmp/name")).toBe(0)
    return look(...given)
  }
  const found = await tree.find("/tmp/name", false)
  expect(found?.target).toBeUndefined()
  expect(beside.system.stat("/tmp/name")).toMatchObject({ ino: found?.stat.ino })
})
testInRust("the page can't have more files open than a process, and says so", async () => {
  const { files } = machineOf()
  const directories = new Directories(files)
  const { contents } = new PageStore(files)
  ends.push(() => directories.end())
  const held: number[] = []
  let errno: unknown = 0
  while (errno === 0 && held.length < TOO_MANY)
    errno = await errnoOf(directories.hold("/tmp").then((number) => held.push(number)))
  expect(errno).toBe(Errno.EMFILE)
  expect(held.length).toBe(1024)
  expect(await errnoOf(contents.write("/tmp/file", OLD))).toBe(Errno.EMFILE)
  await directories.release(held[0]!)
  await contents.write("/tmp/file", OLD)
  expect(await contents.read("/tmp/file")).toEqual(OLD)
})
