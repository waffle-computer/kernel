/** `filesystem.directoryHandle`: a number for a directory that stays the same one, whatever its name becomes. */
import { afterAll, afterEach, expect, mock, test } from "bun:test"
import { ActsAs } from "../../../../../kernel/core/shared-numbers.ts"
import { sharedDirectories } from "../../../../../kernel/page/api/mounts/directories.ts"
import { Directories } from "../../../../../kernel/page/own/directories.ts"
import { Ending } from "../../../../../kernel/page/own/ending.ts"
import { Errno, VfsErrnoError } from "../../../../../vfs/errno.ts"
import { newStat, Errno as StoreErrno } from "../../../../../kernel/tables/files.ts"
import { Disk, errnoOf } from "../files/file-runtime.ts"
import { failOnce, offline } from "../later-page.ts"
import { endAll, start } from "../rooted/product.ts"
import { chooseForFile } from "../../../scene.ts"

await chooseForFile(afterAll)

afterEach(endAll)

test("a handle keeps the directory in use until it is released, and that counts once", async () => {
  const { filesystem, open } = await start()
  await filesystem.mkdirp("/run/app")
  const before = open()
  const first = await filesystem.directoryHandle("/run/app")
  const second = await filesystem.directoryHandle("/run/app")
  expect(second.handle).not.toBe(first.handle)
  expect(open()).toBe(before + 2)
  first.release()
  first.release()
  await filesystem.sync()
  expect(open()).toBe(before + 1)
  second.release()
  await filesystem.sync()
  expect(open()).toBe(before)
  // The numbers of closed ones are not used again.
  const third = await filesystem.directoryHandle("/run/app")
  expect([first.handle, second.handle]).not.toContain(third.handle)
})
test("code that couldn't be loaded once is asked for again", async () => {
  const { files } = await start()
  const download = mock(() => import("../../../../../kernel/page/own/directories.ts"))
  failOnce(download)
  const directories = sharedDirectories(async () => ({ files }), new Ending(), download)
  await expect(directories()).rejects.toMatchObject({ name: "RuntimeFileError", cause: offline })
  const all = await directories()
  expect(all).toBeInstanceOf(Directories)
  expect(await directories()).toBe(all)
  expect(download).toHaveBeenCalledTimes(3)
})
test("only a directory has a handle, also behind a link", async () => {
  const { filesystem, beside, open } = await start()
  await filesystem.mkdirp("/work/dir")
  await filesystem.writeFile("/work/file", "x")
  beside.root.symlink("dir", "/work/link")
  const before = open()
  const lease = await filesystem.directoryHandle("/work/link")
  lease.release()
  expect(await errnoOf(filesystem.directoryHandle("/work/file"))).toBe(Errno.ENOTDIR)
  expect(await errnoOf(filesystem.directoryHandle("/work/missing"))).toBe(Errno.ENOENT)
  await filesystem.sync()
  expect(open()).toBe(before)
})
test("the end closes those that nobody has released", async () => {
  const { runtime, filesystem, open } = await start()
  const lease = await filesystem.directoryHandle("/")
  // Who uses the runtime may still ask for one while it ends.
  let last: unknown
  runtime.onDispose(async () => {
    last = (await filesystem.directoryHandle("/tmp")).handle
  })
  await runtime.dispose()
  expect(last).toBeNumber()
  expect(open()).toBe(0)
  lease.release()
  await expect(filesystem.directoryHandle("/")).rejects.toThrow("Runtime is disposed")
})

test.each([Disk.NONE, Disk.FORGETFUL])(
  "a number leads to the same directory when its name is gone, disk: %s",
  async (disk) => {
    const all = await start({ disk })
    const { filesystem, files, beside } = all
    await filesystem.writeFile("/work/old/file", "x")
    const directories = new Directories(files)
    const number = await directories.hold("/work/old")
    const own = beside.world.rowOf("/work/old")
    const child = beside.root.look("/work/old/file").ino
    await filesystem.move("/work/old", "/work/new")
    await filesystem.mkdirp("/work/old")
    const { inRust } = files
    const found = newStat()
    const look = (): number => {
      const row = directories.rowOf(number)
      if (inRust) return inRust.sure(inRust.stat("file", true, found, row))
      return files.stat(row, "file", true, found)
    }
    expect(Math.abs(await files.patient(look))).toBe(0)
    expect(found.ino).toBe(child)
    expect(directories.rowOf(number)).toBe(own)
    expect(beside.world.rowOf("/work/new")).toBe(own)
    await filesystem.remove("/work/new")
    const make = (): number => {
      const from = directories.rowOf(number)
      if (inRust) return inRust.sure(inRust.mkdir("late", 0o755, { from, acts: ActsAs.Itself }))
      return files.mkdir(from, "late", 0o755)
    }
    expect(await files.patient(make)).toBe(-StoreErrno.NOENT)
    await directories.release(number)
    for (const wrong of [number, 0, -1])
      expect(() => directories.rowOf(wrong)).toThrow(VfsErrnoError)
    await directories.end()
  },
)
