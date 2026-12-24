/** The filesystem for unit tests of products: what works without `root`. */
import { expect, test } from "bun:test"
import { createTestFilesystem } from "../../../../../testing/filesystem.ts"
import { memoryMachine } from "../../../../../testing/memory-machine.ts"
import { Errno } from "../../../../../vfs/errno.ts"
import { type Files, newStat, ROOT_INO, USER } from "../../../core.ts"
import { collectGarbage } from "../../../../collect-garbage.ts"
import { LastCalls } from "../../../../../kernel/page/own/last-calls.ts"
import { PageStore } from "../../../../../kernel/page/own/store.ts"
import { errnoOf } from "./file-runtime.ts"

const MIB = 1024 * 1024
/** Nobody ends it, so its calls may wait. */
const storeOf = (files: Files): PageStore => new PageStore(files, new LastCalls(files.w, 0))

test("several live side by side, and say what a disk would keep", async () => {
  const [memory, disk] = await Promise.all([
    createTestFilesystem(),
    createTestFilesystem({ storage: "disk" }),
  ])
  expect((await memory.sync()).map(({ kind }) => kind)).toEqual(["volatile"])
  expect((await disk.sync()).map(({ kind }) => kind)).toEqual(["durable"])
  await Promise.all([memory.dispose(), disk.dispose()])
})
test("after its end every call says so, and the end is one", async () => {
  const filesystem = await createTestFilesystem({ storage: "disk" })
  const end = filesystem.dispose()
  expect(filesystem.dispose()).toBe(end)
  await end
  expect(await errnoOf(filesystem.sync())).toBe(Errno.EBADF)
  expect(await errnoOf(filesystem.root("/"))).toBe(Errno.EBADF)
  expect(await errnoOf(filesystem.reconcile("0", "x"))).toBe(Errno.EBADF)
})
test.each([true, false])("files come back whole, with a disk: %p", async (isOnDisk) => {
  const { files, stop } = memoryMachine(isOnDisk, 8 * MIB)
  const { contents, tree, saving } = storeOf(files)
  const all = Array.from({ length: 6 }, (_, at) => new Uint8Array(MIB).fill(at + 1))
  for (const [at, bytes] of all.entries()) await contents.write(`/dir/${at}`, bytes)
  if (isOnDisk) await saving.sync()
  for (const [at, bytes] of all.entries()) expect(await contents.read(`/dir/${at}`)).toEqual(bytes)
  expect(await tree.paths("/")).toHaveLength(all.length)
  const top = newStat()
  files.stat(ROOT_INO, "/", true, top)
  expect([top.uid, top.gid]).toEqual([USER, USER])
  await stop()
})
test("a budget is what files may take, about", async () => {
  const { files, stop } = memoryMachine(false, 64 * 1024)
  const { contents } = storeOf(files)
  await contents.write("/fits", new Uint8Array(48 * 1024))
  expect(await errnoOf(contents.write("/big", new Uint8Array(32 * 1024)))).toBe(Errno.ENOSPC)
  await stop()
})
test("one that has ended keeps no memory, although its owner has it still", async () => {
  const before = SharedArrayBuffer
  let table: WeakRef<SharedArrayBuffer> | undefined
  globalThis.SharedArrayBuffer = new Proxy(before, {
    construct(target, [length]: [number]) {
      const buffer = new target(length)
      if (length > MIB) table = new WeakRef(buffer)
      return buffer
    },
  })
  const filesystem = await createTestFilesystem({ storage: "disk" }).finally(
    () => (globalThis.SharedArrayBuffer = before),
  )
  await filesystem.dispose()
  expect(await collectGarbage(() => table !== undefined && table.deref() === undefined)).toBe(true)
  expect(await errnoOf(filesystem.sync())).toBe(Errno.EBADF)
}, 20_000)
