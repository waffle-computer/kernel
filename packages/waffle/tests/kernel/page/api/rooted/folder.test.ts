/** What a product does with a folder of the system: files, links and directories in it. */
import { afterEach, expect, test } from "bun:test"
import { Errno } from "../../../../../vfs/errno.ts"
import type { RootedFilesystem } from "../../../../../kernel/page/types/rooted.ts"
import { errnoOf, fileRuntime, type FileRuntime } from "../files/file-runtime.ts"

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
  expect(await errnoOf(system.stat("."))).toBe(Errno.ESTALE)
})
