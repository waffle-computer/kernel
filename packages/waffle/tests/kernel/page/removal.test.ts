/** What the page removes with all that is in it. Nothing of it goes when the whole can't: a volume keeps its place, and a folder itself. */
import { afterAll, afterEach, expect, test } from "bun:test"
import { Errno } from "../../../vfs/errno.ts"
import { isInRust } from "../core/files.ts"
import { chooseForFile } from "../scene.ts"
import { afterLook } from "./after-look.ts"
import { errnoOf, type FileRuntime } from "./api/files/file-runtime.ts"
import { bytesOf, endAll, start } from "./api/rooted/product.ts"

await chooseForFile(afterAll)
afterEach(endAll)

const testInRust = test.skipIf(!isInRust())
const [HERE, THERE] = ["/tmp/here", "/tmp/there"] as const

/**
 * A tree with a file and a volume, in a directory that a program can give another name. The file is older, so whoever empties the tree
 * comes to it first.
 */
async function withVolume() {
  const all = await start()
  const { root, system } = all.beside
  for (const path of ["", "/folder", "/folder/tree"]) expect(system.mkdir(`${HERE}${path}`)).toBe(0)
  expect(system.write(`${HERE}/folder/tree/file`, bytesOf("kept"))).toBe(4)
  expect(system.mkdir(`${HERE}/folder/tree/disk`)).toBe(0)
  root.mount(`${HERE}/folder/tree/disk`)
  let [now, next]: readonly string[] = [HERE, THERE]
  let turns = 0
  const turn = (): void => {
    turns++
    expect(system.rename(now!, next!)).toBe(0)
    ;[now, next] = [next, now]
  }
  return { all, turn, turns: () => turns }
}
/** How long the file of the tree is, whatever name the directory above has. */
function sizeOf({ beside }: FileRuntime): number | undefined {
  const found = [HERE, THERE].map((top) => beside.system.stat(`${top}/folder/tree/file`))
  const file = found.find((seen) => typeof seen === "object")
  return typeof file === "object" ? Number(file.size) : undefined
}

test("a folder that somebody has removed can't remove itself", async () => {
  const { beside, filesystem } = await start()
  expect(beside.system.mkdir(HERE)).toBe(0)
  const folder = await filesystem.root(HERE, { binding: "inode" })
  for (const isGone of [false, true]) {
    if (isGone) expect(beside.system.rmdir(HERE)).toBe(0)
    for (const path of [".", "..", "/"])
      expect([path, await errnoOf(folder.unlink(path, { recursive: true }))]).toEqual([
        path,
        Errno.EINVAL,
      ])
  }
  expect(await folder.unlink("none", { recursive: true })).toBe(false)
})
test("a tree with a volume in it stays, and so does a volume", async () => {
  const { all } = await withVolume()
  const folder = await all.filesystem.root(`${HERE}/folder`, { binding: "inode" })
  for (const path of ["tree", "tree/disk"])
    expect(await errnoOf(folder.unlink(path, { recursive: true }))).toBe(Errno.EBUSY)
  for (const path of ["", "/folder", "/folder/tree", "/folder/tree/disk"])
    expect(await errnoOf(all.filesystem.remove(`${HERE}${path}`))).toBe(Errno.EBUSY)
  expect(sizeOf(all)).toBe(4)
})
testInRust(
  "a volume is seen also when a directory above it gets another name each time",
  async () => {
    const { all, turn, turns } = await withVolume()
    const folder = await all.filesystem.root(`${HERE}/folder`, { binding: "inode" })
    afterLook(all.files, "tree", turn, 2)
    expect(await errnoOf(folder.unlink("tree", { recursive: true }))).toBe(Errno.EBUSY)
    expect(turns()).toBeGreaterThan(0)
    expect(sizeOf(all)).toBe(4)
  },
)
testInRust(
  "a volume is seen also when a directory above it is elsewhere for a moment",
  async () => {
    const { all, turn, turns } = await withVolume()
    const inRust = all.files.inRust!
    const rmdir = inRust.rmdir.bind(inRust)
    let isElsewhere = false
    const both = (): void => {
      turn()
      isElsewhere = !isElsewhere
    }
    afterLook(all.files, `${HERE}/folder/tree`, both)
    inRust.rmdir = (...given) => {
      if (isElsewhere) both()
      return rmdir(...given)
    }
    expect(await errnoOf(all.filesystem.remove(`${HERE}/folder/tree`))).toBe(Errno.EBUSY)
    expect(turns()).toBeGreaterThan(0)
    expect(sizeOf(all)).toBe(4)
  },
)
