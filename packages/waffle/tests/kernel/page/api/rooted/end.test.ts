/** What is left of folders and open files when they are closed, moved, or when the runtime ends. */
import { afterAll, afterEach, expect, test } from "bun:test"
import { Errno } from "../../../../../vfs/errno.ts"
import { Open } from "../../../../../kernel/abi/wire.ts"
import { Errno as StoreErrno } from "../../../../../kernel/tables/files.ts"
import { isInRust } from "../../../core/files.ts"
import { Disk, errnoOf, fileRuntime } from "../files/file-runtime.ts"
import {
  bytesOf,
  durable,
  endAll,
  names,
  read,
  stageOf,
  start,
  visible,
  waiting,
  write,
} from "./product.ts"
import { chooseForFile } from "../../../scene.ts"

await chooseForFile(afterAll)

afterEach(endAll)

test("a folder is good as long as it has its name, or for as long as it exists", async () => {
  const { filesystem } = await start()
  const top = await filesystem.root("/")
  await top.mkdir("a/b", { recursive: true })
  const byName = await filesystem.root("/a/b")
  const itself = await filesystem.root("/a/b", { binding: "inode" })
  await write(byName, "file", "x")
  await top.rename("a", "moved")
  expect(await errnoOf(byName.stat("file"))).toBe(Errno.ESTALE)
  expect(await read(itself, "file")).toBe("x")
  await itself.symlink("/file", "link")
  expect(await read(itself, "link")).toBe("x")
  // It does not come back to life with its name.
  await top.rename("moved", "a")
  expect(await errnoOf(byName.stat("file"))).toBe(Errno.ESTALE)
  expect(await errnoOf(byName.mkdir("new"))).toBe(Errno.ESTALE)
  await top.unlink("a", { recursive: true })
  expect(await errnoOf(itself.stat("file"))).toBe(Errno.ENOENT)
  expect(await errnoOf(itself.mkdir("new"))).toBe(Errno.ENOENT)
  expect(await errnoOf(itself.replaceFile("new", bytesOf("x"), visible("1")))).toBe(Errno.ENOENT)
  await top.mkdir("a/b", { recursive: true })
  expect(await errnoOf(byName.stat("."))).toBe(Errno.ESTALE)
})
test("a closed folder takes no calls, and its pages end", async () => {
  const { filesystem, open } = await start()
  const before = open()
  const root = await filesystem.root("/")
  for (let i = 0; i < 5; i++) await write(root, `file ${i}`, "x")
  const pages = root.readdir(".", { pageEntries: 2 })[Symbol.asyncIterator]()
  expect((await pages.next()).value).toHaveLength(2)
  await root.close()
  await root.close()
  expect(await errnoOf(pages.next())).toBe(Errno.EBADF)
  const calls = [root.stat("file 1"), root.sync(), root.stageFile(), names(root, ".")]
  expect(await Promise.all(calls.map(errnoOf))).toEqual(calls.map(() => Errno.EBADF))
  expect(open()).toBe(before)
})
// Rust makes a file with all of its mode, in the same change.
const testInSteps = test.skipIf(isInRust())
testInSteps(
  "a new file that cannot get its mode leaves nothing open, and nothing waits",
  async () => {
    const all = await start()
    const { filesystem, files, open } = all
    const root = await filesystem.root("/")
    await root.replaceFile("a", bytesOf("x"), visible("1"))
    const before = open()
    if (files.inRust) throw new Error("Expected a two-step mode change")
    const chmodOpen = files.chmodOpen.bind(files)
    files.chmodOpen = () => -StoreErrno.IO
    const mode = 0o4755
    expect(await errnoOf(root.stageFile({ mode }))).toBe(Errno.EIO)
    const request = { ...visible("2"), mode }
    expect(await errnoOf(root.replaceFile("a", bytesOf("y"), request))).toBe(Errno.EIO)
    expect(open()).toBe(before)
    expect(waiting(all)).toEqual([])
    files.chmodOpen = chmodOpen
    await root.replaceFile("a", bytesOf("y"), request)
    expect((await root.stat("a")).mode).toBe(mode)
  },
)
test("whoever stops listing in the middle leaves nothing open", async () => {
  const { filesystem, open } = await start()
  await filesystem.mkdirp("/own")
  const root = await filesystem.root("/own")
  for (let i = 0; i < 5; i++) await write(root, `file ${i}`, "x")
  const before = open()
  for await (const page of root.readdir(".", { pageEntries: 1 })) {
    expect(page).toHaveLength(1)
    break
  }
  expect(open()).toBe(before)
  for (const pageEntries of [0, -1, Number.NaN])
    expect(() => root.readdir(".", { pageEntries })).toThrow()
  // New names don't move the ones that are still to come.
  const seen: string[] = []
  for await (const page of root.readdir(".", { pageEntries: 1 })) {
    seen.push(...page.map(({ name }) => new TextDecoder().decode(name)))
    if (seen.length === 1) await root.unlink(seen[0]!)
  }
  expect(seen.toSorted()).toEqual(["file 0", "file 1", "file 2", "file 3", "file 4"])
})
for (const disk of [Disk.NONE, Disk.CALM])
  test(`the end of the runtime closes everything, with files ${disk === Disk.NONE ? "in memory" : "on a disk"}`, async () => {
    const all = await fileRuntime({ disk })
    const { filesystem, runtime, open } = all
    const root = await filesystem.root("/")
    await write(root, "a", "x")
    const file = await root.open("a", { access: "read" })
    const twin = await file.duplicate()
    const revision = await root.openRevision("a")
    const stage = await stageOf(root, "never wanted")
    const pages = root.readdir(".")[Symbol.asyncIterator]()
    await pages.next()
    const options = disk === Disk.NONE ? visible("1") : durable("1")
    const running = root.replaceFile("b", bytesOf("in time"), options)
    // Whoever cleans up when the programs are over can still use the folder.
    runtime.onDispose(async () => {
      await root.replaceFile("last", bytesOf("in a hook"), visible("2"))
    })
    await Promise.all([runtime.dispose(), running])
    expect(open()).toBe(0)
    expect(waiting(all)).toEqual([])
    const late = [
      root.stat("a"),
      root.sync(),
      file.read(new Uint8Array(1)),
      twin.stat(),
      revision.read(new Uint8Array(1), 0n),
      stage.write(bytesOf("x")),
      pages.next(),
    ]
    expect(await Promise.all(late.map(errnoOf))).toEqual(late.map(() => Errno.EBADF))
    await Promise.all([root.close(), file.close(), twin.close(), revision.close(), stage.abort()])
    await expect(filesystem.root("/")).rejects.toThrow("Runtime is disposed")
    await expect(filesystem.reconcile("0", "1")).rejects.toThrow("Runtime is disposed")
    expect(all.beside.root.isThere("/last")).toBe(true)
  })
test("a stage waits where only root sees it, and is gone when nobody wants it", async () => {
  const all = await start()
  const root = await all.filesystem.root("/")
  const stage = await stageOf(root, "x")
  expect(waiting(all)).toHaveLength(1)
  const seen = all.beside.user.open("/.waffle-replace", { how: Open.DIRECTORY })
  expect(seen).toBe(-StoreErrno.ACCES)
  const asked = root.replaceFile("other", await stageOf(root, "y"), visible("0"))
  const wanted = await stageOf(root, "z")
  const running = root.replaceFile("wanted", wanted, visible("wanted"))
  expect(await errnoOf(wanted.abort())).toBe(Errno.EINVAL)
  await Promise.all([asked, running])
  await wanted.abort()
  await stage.abort()
  await stage.abort()
  expect(waiting(all)).toEqual([])
  expect(await read(root, "wanted")).toBe("z")
  expect(await errnoOf(stage.write(bytesOf("x")))).toBe(Errno.EINVAL)
  expect(await errnoOf(root.replaceFile("a", stage, visible("1")))).toBe(Errno.EINVAL)
})
test("a runtime that nobody asked for a folder ends without one", async () => {
  const { runtime, filesystem } = await fileRuntime()
  await filesystem.ready()
  await runtime.dispose()
  await expect(filesystem.root("/")).rejects.toThrow("Runtime is disposed")
})
