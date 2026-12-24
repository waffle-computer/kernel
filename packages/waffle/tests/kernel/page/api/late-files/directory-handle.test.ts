/** `directoryHandle`: a directory that stays the same one for as long as somebody needs it. */
import { afterEach, expect, test } from "bun:test"
import { Errno } from "../../../../../vfs/errno.ts"
import { newStat, ROOT_INO } from "../../../core.ts"
import { errnoOf } from "../files/file-runtime.ts"
import { asRoot, endAll, start } from "../rooted/product.ts"

afterEach(endAll)

test("a lease keeps its directory, whatever becomes of the name", async () => {
  const { filesystem, files, open } = await start()
  await filesystem.mkdirp("/tmp/service")
  await filesystem.writeFile("/tmp/service/file", "text")
  const before = open()
  const ino = Number((await filesystem.stat("/tmp/service"))!.ino)
  const inoOf = async (handle: number): Promise<number> => {
    const stat = newStat()
    await asRoot(files, () => files.fstat(handle, stat))
    return stat.ino
  }
  const lease = await filesystem.directoryHandle("/tmp/service")
  expect(open()).toBe(before + 1)
  await asRoot(files, () => files.rename(ROOT_INO, "/tmp/service", ROOT_INO, "/tmp/moved"))
  await filesystem.mkdirp("/tmp/service")
  expect(await inoOf(lease.handle)).toBe(ino)
  lease.release()
  await filesystem.sync()
  expect(open()).toBe(before)

  // Another one may have the number now, and a second release leaves that alone.
  const next = await filesystem.directoryHandle("/tmp/moved")
  lease.release()
  await filesystem.sync()
  expect(open()).toBe(before + 1)
  expect(await inoOf(next.handle)).toBe(ino)
})

test("only a directory has a lease", async () => {
  const { filesystem } = await start()
  await filesystem.writeFile("/tmp/file", "text")
  expect(await errnoOf(filesystem.directoryHandle("/tmp/none"))).toBe(Errno.ENOENT)
  expect(await errnoOf(filesystem.directoryHandle("/tmp/file"))).toBe(Errno.ENOTDIR)
})

test("a runtime that ends closes the leases that nobody has released", async () => {
  const { filesystem, runtime, open } = await start()
  const lease = await filesystem.directoryHandle("/tmp")
  const late = filesystem.directoryHandle("/tmp").catch(() => undefined)
  await runtime.dispose()
  await late
  expect(open()).toBe(0)
  lease.release()
  await expect(filesystem.directoryHandle("/tmp")).rejects.toThrow()
})
