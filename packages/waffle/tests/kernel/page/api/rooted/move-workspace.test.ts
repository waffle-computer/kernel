/** The example that moves files to a workspace of another version. The browser suite `older-workspace` runs it with the old version. */
import { afterAll, afterEach, expect, test } from "bun:test"
import { backUp, restore } from "../../../../../examples/move-workspace.ts"
import type { RootedFilesystem } from "../../../../../kernel/page/types/rooted.ts"
import { SIZE_MOST } from "../../../core.ts"
import { describeTree, layTree } from "../../../older-app/tree.ts"
import { chooseForFile } from "../../../scene.ts"
import { Disk, fileRuntime, type FileRuntime } from "../files/file-runtime.ts"

await chooseForFile(afterAll)

let made: FileRuntime | undefined
afterEach(async () => {
  const last = made
  made = undefined
  await last?.runtime.dispose()
  expect(last?.open() ?? 0).toBe(0)
})
/** Two empty folders on a disk, which has more room than the memory. */
async function start(): Promise<readonly [RootedFilesystem, RootedFilesystem]> {
  made = await fileRuntime({ disk: Disk.CALM })
  const { filesystem } = made
  await filesystem.ready()
  for (const path of ["/from", "/to"]) await filesystem.mkdirp(path)
  return [await filesystem.root("/from"), await filesystem.root("/to")]
}
const put = (root: RootedFilesystem, path: string, text: string): Promise<unknown> =>
  root.replaceFile(path, new TextEncoder().encode(text), {
    operation: crypto.randomUUID(),
    durability: "visible",
  })

test("everything comes along", async () => {
  const [from, to] = await start()
  await layTree(from)
  const laid = await describeTree(from)
  await restore(to, await backUp(from))
  expect(await describeTree(to)).toEqual([...laid])
})
test("two names of a symbolic link stay names of one", async () => {
  const [from, to] = await start()
  await from.symlink("missing", "a")
  await from.link("a", "b")
  await restore(to, await backUp(from))
  const [a, b] = [await to.stat("a", { follow: false }), await to.stat("b", { follow: false })]
  expect([a.kind, a.nlink, b.nlink, b.ino]).toEqual(["symlink", 2n, 2n, a.ino])
})
test("a backup with fewer or more bytes than it says restores nothing", async () => {
  const [from, to] = await start()
  await put(from, "file", "abc")
  const backup = await backUp(from)
  const empty = await describeTree(to)
  const wrong = [
    new Blob([]),
    backup.slice(0, 3),
    backup.slice(0, 20),
    backup.slice(0, backup.size - 1),
    new Blob([backup, "d"]),
  ]
  for (const one of wrong) {
    await expect(restore(to, one)).rejects.toThrow("The backup isn't complete")
    expect(await describeTree(to)).toEqual([...empty])
  }
  await restore(to, backup)
  expect(new TextDecoder().decode((await to.readFile("file")).bytes)).toBe("abc")
})
test("a backup with a size that no file has restores nothing", async () => {
  const [, to] = await start()
  const empty = await describeTree(to)
  const withSizes = (...sizes: readonly number[]): Blob => {
    const times = { atimeNs: "0", mtimeNs: "0" }
    const entries = sizes.map((size, i) => ({
      path: `${i}`,
      kind: "file",
      mode: 0o644,
      size,
      ...times,
    }))
    const list = new TextEncoder().encode(JSON.stringify(entries))
    const backup = new Blob([new Uint32Array([list.length]), list, "abc"])
    // Nobody has to make gigabytes for this: it says that it is as long as its list says.
    const size = backup.size - 3 + sizes.reduce((sum, one) => sum + one, 0)
    return { size, slice: (from, to) => backup.slice(from, to) } as Blob
  }
  for (const backup of [withSizes(-1, 4), withSizes(1.5, 1.5), withSizes(SIZE_MOST + 1)]) {
    await expect(restore(to, backup)).rejects.toThrow("The backup isn't complete")
    expect(await describeTree(to)).toEqual([...empty])
  }
})
test("a file that the new version can't store is refused before it is read", async () => {
  const [from] = await start()
  await put(from, "file", "abc")
  const read = (): Promise<never> => Promise.reject(new Error("It is read"))
  let closed = 0
  const withSize = (size: number): RootedFilesystem => ({
    ...from,
    openRevision: async (path) => {
      const file = await from.openRevision(path)
      const close = (): Promise<void> => {
        closed++
        return file.close()
      }
      return { ...file, size: BigInt(size), read, close }
    },
  })
  await expect(backUp(withSize(SIZE_MOST))).rejects.toThrow("It is read")
  await expect(backUp(withSize(SIZE_MOST + 1))).rejects.toThrow("the new version can't store")
  expect(closed).toBe(2)
})
test("a file comes along whole when each read gives only some of its bytes", async () => {
  const [from, to] = await start()
  await put(from, "file", "abcdefgh")
  const slow: RootedFilesystem = {
    ...from,
    openRevision: async (path) => {
      const file = await from.openRevision(path)
      return {
        ...file,
        size: file.size,
        read: (into, offset) => file.read(into.subarray(0, 3), offset),
        close: () => file.close(),
      }
    },
  }
  await restore(to, await backUp(slow))
  expect(new TextDecoder().decode((await to.readFile("file")).bytes)).toBe("abcdefgh")
})
