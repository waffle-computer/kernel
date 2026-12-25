/** Trees that a folder takes away, where the path to something in them is longer than any path can be. */
import { afterEach, expect, test } from "bun:test"
import type { RootedFilesystem } from "../../../kernel/page/types/rooted.ts"
import { Errno } from "../../../vfs/errno.ts"
import { errnoOf } from "../../kernel/page/api/files/file-runtime.ts"
import { endAll, mountAt, names, start } from "../../kernel/page/api/rooted/product.ts"

afterEach(endAll)

/** Two of these in a row are longer than the 4,096 bytes of a path. */
const LEVELS = Array.from({ length: 1_500 }, () => "d").join("/")
const [BEFORE, AFTER] = ["a-first", "z-last"]
const PAGES = 16_384
const FEW_PAGES = 512
const PIECE = 1 << 14
const LIMIT_MS = 60_000

/** `/work/tree` has an empty directory on each side of `deep`, and below that more levels than a path can name. The last one may have a volume in it. */
async function deepTree(hasVolume: boolean): Promise<RootedFilesystem> {
  const { filesystem, files } = await start({ pages: PAGES })
  const work = await filesystem.root("/work")
  await work.mkdir(`tree/${BEFORE}`, { recursive: true })
  await work.mkdir(`tree/deep/${LEVELS}`, { recursive: true })
  await work.mkdir(`tree/${AFTER}`)
  await work.mkdir(`lower/${LEVELS}`, { recursive: true })
  if (hasVolume) await mountAt(files, `/work/lower/${LEVELS}/disk`)
  await work.rename("lower", `tree/deep/${LEVELS}/lower`)
  return work
}

test(
  "a tree goes, however deep it is",
  async () => {
    const work = await deepTree(false)
    expect(await work.unlink("tree", { recursive: true })).toBe(true)
    expect(await names(work, ".")).toEqual([])
  },
  LIMIT_MS,
)
test(
  "a volume deeper than any path keeps the directories that it is in",
  async () => {
    const work = await deepTree(true)
    expect(await errnoOf(work.unlink("tree", { recursive: true }))).toBe(Errno.EBUSY)
    expect(await names(work, "tree")).toContain("deep")
  },
  LIMIT_MS,
)
// What comes before it is removed. A volume whose path can be told is noticed before the first change.
test.failing(
  "and nothing beside them is removed either",
  async () => {
    const work = await deepTree(true)
    await errnoOf(work.unlink("tree", { recursive: true }))
    expect(await names(work, "tree")).toEqual([BEFORE, "deep", AFTER])
  },
  LIMIT_MS,
)
test("a tree can go when memory has no room for anything more", async () => {
  const { filesystem } = await start({ pages: FEW_PAGES })
  const work = await filesystem.root("/work")
  await work.mkdir("tree/deep", { recursive: true })
  const piece = new Uint8Array(PIECE)
  let errno: unknown
  for (let i = 0; typeof errno !== "number"; i++)
    errno = await errnoOf(filesystem.writeFile(`/work/tree/deep/${i}`, piece))
  expect(errno).toBe(Errno.ENOSPC)
  expect(await work.unlink("tree", { recursive: true })).toBe(true)
  expect(await names(work, ".")).toEqual([])
  await filesystem.writeFile("/work/file", piece)
})
test("a path with several missing directories is missing, and one through a file is wrong", async () => {
  const { filesystem } = await start()
  await filesystem.writeFile("/work/file", "x")
  const work = await filesystem.root("/work")
  expect(await work.unlink("missing/deeper/entry", { recursive: true })).toBe(false)
  expect(await errnoOf(work.unlink("file/deeper/entry", { recursive: true }))).toBe(Errno.ENOTDIR)
})
test("a folder that refuses links can't be opened through one either", async () => {
  const { filesystem } = await start()
  const work = await filesystem.root("/work")
  await work.mkdir("real/sub", { recursive: true })
  await work.symlink("real", "way")
  const open = (path: string) => errnoOf(filesystem.root(path, { symlinks: "reject" }))
  expect(await open("/work/way/sub")).toBe(Errno.ELOOP)
  expect(await open("/work/way")).toBe(Errno.ELOOP)
  expect(await open("/work/real/sub")).toMatchObject({ answer: {} })
})
