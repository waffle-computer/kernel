/** `filesystem.directoryHandle`: a number for a directory that stays the same one, whatever its name becomes. */
import { afterEach, expect, mock, test } from "bun:test"
import { sharedDirectories } from "../../../../../kernel/page/api/mounts/directories.ts"
import { Directories } from "../../../../../kernel/page/own/directories.ts"
import { Ending } from "../../../../../kernel/page/own/ending.ts"
import { Errno, VfsErrnoError } from "../../../../../vfs/errno.ts"
import { newStat, ROOT_INO, StoreErrno } from "../../../core.ts"
import { Disk, errnoOf, type FileRuntime } from "../files/file-runtime.ts"
import { asRoot, endAll, start } from "../rooted/product.ts"

afterEach(endAll)

/** The number that a file keeps, or an errno below zero. */
function inoAt({ files }: FileRuntime, from: number, name: string): bigint | number {
  const stat = newStat()
  files.actFor(0, 0)
  const errno = files.stat(from, name, true, stat)
  return errno < 0 ? errno : BigInt(stat.ino)
}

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
  const offline = new Error("offline")
  const download = mock(() => import("../../../../../kernel/page/own/directories.ts"))
  download.mockRejectedValueOnce(offline)
  const directories = sharedDirectories(async () => ({ files }), new Ending(), download)
  await expect(directories()).rejects.toMatchObject({ name: "RuntimeFileError", cause: offline })
  const all = await directories()
  expect(all).toBeInstanceOf(Directories)
  expect(await directories()).toBe(all)
  expect(download).toHaveBeenCalledTimes(2)
})
test("only a directory has a handle, also behind a link", async () => {
  const { filesystem, files, open } = await start()
  await filesystem.mkdirp("/work/dir")
  await filesystem.writeFile("/work/file", "x")
  await asRoot(files, () => files.symlink("dir", ROOT_INO, "/work/link"))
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
    const { filesystem, files } = all
    await filesystem.writeFile("/work/old/file", "x")
    const directories = new Directories(files)
    const number = await directories.hold("/work/old")
    const own = inoAt(all, ROOT_INO, "/work/old")
    await filesystem.move("/work/old", "/work/new")
    await filesystem.mkdirp("/work/old")
    expect(
      await files.patient(() => files.stat(directories.rowOf(number), "file", true, newStat())),
    ).toBe(0)
    expect(inoAt(all, directories.rowOf(number), ".")).toBe(own)
    await filesystem.remove("/work/new")
    const make = (): number => files.mkdir(directories.rowOf(number), "late", 0o755)
    expect(await files.patient(make)).toBe(-StoreErrno.NOENT)
    await directories.release(number)
    for (const wrong of [number, 0, -1])
      expect(() => directories.rowOf(wrong)).toThrow(VfsErrnoError)
    await directories.end()
  },
)
