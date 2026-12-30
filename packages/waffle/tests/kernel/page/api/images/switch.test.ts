/** A page changes its whole system in one step, goes back, and starts with what it has chosen. */
import { afterAll, afterEach, expect, test } from "bun:test"
import type { RootedFilesystem } from "../../../../../kernel/page/types/rooted.ts"
import { Errno } from "../../../../../vfs/errno.ts"
import { MemoryFile } from "../../../../store/memory-file.ts"
import { USER } from "../../../../../kernel/tables/layout.ts"
import { patiently, type Someone } from "../../beside.ts"
import { Disk, errnoOf, type FileRuntime } from "../files/file-runtime.ts"
import { bytesOf, endAll, names, read, start } from "../rooted/product.ts"
import {
  census,
  type Contents,
  lead,
  placeOf,
  publish,
  select,
  selected,
  wasDone,
} from "./generations.ts"
import { chooseForFile } from "../../../scene.ts"

await chooseForFile(afterAll)

afterEach(endAll)

const TOOL = "usr/bin/tool"
const system = (text: string): Contents => ({
  [TOOL]: bytesOf(`tool of ${text}`),
  "bin/sh": bytesOf(`sh of ${text}`),
  "usr/bin/deep/er/file": bytesOf(`file of ${text}`),
})
const FOLDERS = ["bin", "usr/bin"]
interface System extends FileRuntime {
  readonly root: RootedFilesystem
  readonly file: MemoryFile
}
/** A new volume with two systems, and the first of them chosen. */
async function twoSystems(): Promise<System> {
  const file = new MemoryFile()
  const all = await start({ disk: Disk.CALM, file })
  const root = await all.filesystem.root("/")
  await publish(root, "one", system("one"))
  for (const folder of FOLDERS) await lead(root, folder)
  await select(root, "one", "first")
  await publish(root, "two", system("two"))
  return { ...all, root, file }
}
/** The page is loaded again, after a crash. */
async function again({ file }: System): Promise<System> {
  const left = new MemoryFile(file.crashed(() => false))
  await endAll()
  const all = await start({ disk: Disk.CALM, file: left })
  return { ...all, root: await all.filesystem.root("/"), file: left }
}
/** A program that has a file of its system open. */
async function reader(user: Someone): Promise<{ read(): string; close(): void }> {
  const fd = await patiently(() => user.open(`/${TOOL}`))
  expect(fd).toBeGreaterThanOrEqual(0)
  return {
    read() {
      const bytes = new Uint8Array(64)
      return new TextDecoder().decode(bytes.subarray(0, user.readFrom(fd, bytes)))
    },
    close: () => void user.close(fd),
  }
}

test("nothing is in the way of a system's own folders in a new volume", async () => {
  const { filesystem } = await start()
  const root = await filesystem.root("/")
  for (const folder of FOLDERS) expect(await errnoOf(root.stat(folder))).toBe(Errno.ENOENT)
})

test("one step changes the whole system, and one more goes back, while a program goes on with what it has", async () => {
  const { root, beside } = await twoSystems()
  const before = [await census(root, placeOf("one")), await census(root, placeOf("two"))]
  const program = await reader(beside.user)
  await select(root, "two", "forward", (await selected(root)).version)
  expect([await read(root, TOOL), await read(root, "bin/sh")]).toEqual(["tool of two", "sh of two"])
  expect(program.read()).toBe("tool of one")
  program.close()
  await select(root, "one", "back", (await selected(root)).version)
  expect([await read(root, TOOL), await read(root, "bin/sh")]).toEqual(["tool of one", "sh of one"])
  expect([await census(root, placeOf("one")), await census(root, placeOf("two"))]).toEqual(before)
})

test("whoever has not seen the last change does not undo it", async () => {
  const { root } = await twoSystems()
  const { version } = await selected(root)
  await select(root, "two", "forward", version)
  expect(await errnoOf(select(root, "one", "late", version))).toBe(Errno.ESTALE)
  expect((await selected(root)).id).toBe("two")
  expect(await wasDone(root, "late")).toBe("not-committed")
})

test("after a crash the choice is there, the page learns of it, and a start changes nothing in either system", async () => {
  let all = await twoSystems()
  const before = [await census(all.root, placeOf("one")), await census(all.root, placeOf("two"))]
  let chosen = "one"
  for (const [id, operation] of [
    ["two", "forward"],
    ["one", "back"],
  ] as const) {
    all = await again(all)
    expect((await selected(all.root)).id).toBe(chosen)
    await select(all.root, id, operation, (await selected(all.root)).version)
    all = await again(all)
    chosen = id
    expect(await wasDone(all.root, operation)).toBe("committed")
    expect(await read(all.root, TOOL)).toBe(`tool of ${id}`)
    expect([
      await census(all.root, placeOf("one")),
      await census(all.root, placeOf("two")),
    ]).toEqual(before)
  }
})

test("after rollback a repeat returns the forward version and a fresh request is stale", async () => {
  const all = await twoSystems()
  const original = await selected(all.root)
  const forward = await select(all.root, "two", "forward", original.version)
  const back = await select(all.root, "one", "back", forward)
  const { root } = await again(all)
  const rolledBack = { id: original.id, version: back }
  expect(back).not.toEqual(original.version)
  expect(await selected(root)).toEqual(rolledBack)
  expect(await select(root, "two", "forward", original.version)).toEqual(forward)
  expect(await selected(root)).toEqual(rolledBack)
  expect(await errnoOf(select(root, "two", "later", original.version))).toBe(Errno.ESTALE)
  expect(await wasDone(root, "later")).toBe("not-committed")
  expect(await selected(root)).toEqual(rolledBack)
  expect(await read(root, TOOL)).toBe("tool of one")
})

test("a volume whose links lead nowhere still starts, so that the page can choose another system", async () => {
  let all = await twoSystems()
  await all.root.unlink(placeOf("one"), { recursive: true })
  await all.root.sync()
  all = await again(all)
  expect(await errnoOf(all.root.stat(TOOL))).toBe(Errno.ENOENT)
  await select(all.root, "two", "rescue", (await selected(all.root)).version)
  expect(await read(all.root, TOOL)).toBe("tool of two")
})

test("a reset gives the user an empty home, and leaves the system and its choice alone", async () => {
  let all = await twoSystems()
  await all.filesystem.writeFile("/home/user/mine", "gone")
  await all.filesystem.writeFile("/home/marker", "kept")
  await all.root.sync()
  all = await again(all)
  expect(await read(all.root, "home/user/mine")).toBe("gone")
  expect(await read(all.root, "home/marker")).toBe("kept")
  const before = await census(all.root, "systems")
  await all.root.unlink("home/user", { recursive: true })
  await all.root.sync()
  all = await again(all)
  expect(await read(all.root, "home/marker")).toBe("kept")
  expect(await names(all.root, "home/user")).toEqual([])
  expect(await all.root.stat("home/user")).toMatchObject({ uid: USER, gid: USER })
  expect(await census(all.root, "systems")).toEqual(before)
})
