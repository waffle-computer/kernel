/** `writeFile` where there is hardly any room: whether it finds that, and otherwise what the file has afterwards. */
import { afterAll, afterEach, expect, test } from "bun:test"
import { fillOnPage } from "../../../../../kernel/page/own/fill-on-page.ts"
import { newStat, Errno as StoreErrno } from "../../../../../kernel/tables/files.ts"
import { Head, PAGE } from "../../../../../kernel/tables/store.ts"
import type { RuntimeOptions } from "../../../../../runtime.ts"
import { Errno } from "../../../../../vfs/errno.ts"
import { optionsFor } from "../late-files/reader.ts"
import { bytesOf, endAll, start } from "../rooted/product.ts"
import { chooseForFile } from "../../../scene.ts"
import { Disk, errnoOf, type FileRuntime } from "./file-runtime.ts"

await chooseForFile(afterAll)
afterEach(endAll)

const MIB = 1024 * 1024
const TOOL = "the program ".repeat(1000)
const much = new Uint8Array(4 * MIB)

test("control: an ordinary file keeps what it has", async () => {
  const { filesystem } = await start({ pages: 512 })
  await filesystem.writeFile("/work/file", TOOL)
  expect(await errnoOf(filesystem.writeFile("/work/file", much))).toBe(Errno.ENOSPC)
  expect((await filesystem.readText("/work/file"))?.length).toBe(TOOL.length)
})

test("a program of the system keeps what it has", async () => {
  const { filesystem } = await start({ pages: 512, tool: bytesOf(TOOL) })
  expect((await filesystem.readText("/bin/tool"))?.length).toBe(TOOL.length)
  expect(await errnoOf(filesystem.writeFile("/bin/tool", much))).toBe(Errno.ENOSPC)
  expect((await filesystem.readText("/bin/tool"))?.length).toBe(TOOL.length)
})

test("a file that awaits its contents still awaits them", async () => {
  const { filesystem } = await start({ pages: 512 })
  await filesystem.mkdirp("/work")
  const root = await filesystem.root("/work")
  await root.createPending("late", await optionsFor(TOOL))
  expect((await root.stat("late")).pending).toBe(true)
  expect(await errnoOf(filesystem.writeFile("/work/late", much))).toBe(Errno.ENOSPC)
  const { pending, size } = await root.stat("late")
  expect({ pending, size }).toEqual({ pending: true, size: BigInt(TOOL.length) })
})

const DONE = { answer: undefined }
const pagesOf = (count: number): Uint8Array<ArrayBuffer> => new Uint8Array(count * PAGE)
/** A file in this folder whose contents are still to come. */
async function pendingIn({ filesystem }: FileRuntime, folder: string, text = TOOL) {
  await filesystem.mkdirp(folder)
  const root = await filesystem.root(folder)
  await root.createPending("late", await optionsFor(text))
  return {
    write: (pages: number) => errnoOf(filesystem.writeFile(`${folder}/late`, pagesOf(pages))),
    isPending: async () => (await root.stat("late")).pending === true,
  }
}

test("the last page of a small volume goes to the map of a longer file", async () => {
  const all = await start({ pages: 512 })
  const at = "/small"
  const maxBytes = 9 * PAGE
  await all.runtime.mounts.mount({ at, type: "tmpfs", maxBytes, createMountPoint: true })
  const late = await pendingIn(all, at)
  // Seven pages need none.
  await all.filesystem.writeFile(`${at}/other`, pagesOf(1))
  expect(await late.write(8)).toBe(Errno.ENOSPC)
  expect(await late.isPending()).toBe(true)
  await all.filesystem.remove(`${at}/other`)
  expect(await late.write(8)).toEqual(DONE)
  expect(await late.isPending()).toBe(false)
})
test.each([7, 8])("a volume has room for %i pages without a map", async (pages) => {
  const all = await start({ pages: 512 })
  const at = "/small"
  const order = { at, type: "tmpfs", maxBytes: 8 * PAGE, createMountPoint: true } as const
  await all.runtime.mounts.mount(order)
  const late = await pendingIn(all, at)
  const fits = pages === 7
  expect(await late.write(pages)).toEqual(fits ? DONE : Errno.ENOSPC)
  expect(await late.isPending()).toBe(!fits)
})

/** So many pages for all files in memory. */
const FEW = 4
const few = { filesystemBudget: { tmpfsBytes: FEW * PAGE } }
test.each(["/run/app", "/work"])(
  "what a deleted file had is free again for a file in %s",
  async (folder) => {
    const all = await start({ pages: 512, options: few })
    const { filesystem } = all
    const late = await pendingIn(all, folder)
    await filesystem.writeFile("/work/old", pagesOf(FEW))
    await filesystem.sync()
    await filesystem.remove("/work/old")
    expect(await late.write(FEW)).toEqual(DONE)
  },
)
test.each(["/run/app", "/work"])(
  "more than there can ever be in %s is refused without a save",
  async (folder) => {
    const all = await start({ pages: 512, options: few })
    const late = await pendingIn(all, folder)
    const asked = (): number => Atomics.load(all.files.w, Head.SYNC_WANT)
    await all.filesystem.sync()
    await all.filesystem.writeFile("/work/new", "text")
    const before = asked()
    expect(await late.write(FEW + 1)).toBe(Errno.ENOSPC)
    expect(asked()).toBe(before)
    expect(await late.isPending()).toBe(true)
  },
)
test("a saved file may be larger than all files in memory", async () => {
  const options: RuntimeOptions = { ...few, filesystem: { storage: "opfs" } }
  const all = await start({ disk: Disk.CALM, pages: 512, options })
  const late = await pendingIn(all, "/work")
  expect(await late.write(FEW * 4)).toEqual(DONE)
})

/** With 512 pages one step of a fill has 32. So the first one of `HALF_FILLED` fits into `LIMIT`, and the second doesn't. */
const [LIMIT, HALF_FILLED] = [36, 40]
/** Whoever wanted to read `late` has brought only its first pages. */
async function halfFilledIn(all: FileRuntime, folder: string) {
  const { files } = all
  const text = "x".repeat(HALF_FILLED * PAGE)
  const late = await pendingIn(all, folder, text)
  const stat = newStat()
  const places = files.inRust.placesOf(files)
  expect(await places.patient(() => places.stat(`${folder}/late`, true, stat))).toBe(0)
  const filled = await fillOnPage(files)(stat.row, stat.source.slice(), bytesOf(text))
  expect(filled).toBe(-StoreErrno.NOSPC)
  expect(await late.isPending()).toBe(true)
  return late
}
/** Without the page for the map of the file, which counts only in a mounted volume. */
const ROOM = { "/small": LIMIT - 1, "/run/app": LIMIT - 1, "/work": LIMIT } as const
type Folder = keyof typeof ROOM
async function startWithLimit(folder: Folder): Promise<FileRuntime> {
  const maxBytes = LIMIT * PAGE
  const isMount = folder === "/small"
  const options = isMount ? {} : { filesystemBudget: { tmpfsBytes: maxBytes } }
  const all = await start({ pages: 512, options })
  if (!isMount) return all
  await all.runtime.mounts.mount({ at: folder, type: "tmpfs", maxBytes, createMountPoint: true })
  return all
}
const folders = Object.keys(ROOM) as Folder[]
test.each(folders)("what half of a file has is room for its new contents in %s", async (folder) => {
  const late = await halfFilledIn(await startWithLimit(folder), folder)
  expect(await late.write(20)).toEqual(DONE)
  expect(await late.isPending()).toBe(false)
})
test.each(folders)(
  "a page more than ever fits is refused in %s, and then what fits goes in",
  async (folder) => {
    const late = await halfFilledIn(await startWithLimit(folder), folder)
    expect(await late.write(ROOM[folder] + 1)).toBe(Errno.ENOSPC)
    expect(await late.isPending()).toBe(true)
    expect(await late.write(ROOM[folder])).toEqual(DONE)
  },
)
