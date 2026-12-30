import { afterAll, expect, test } from "bun:test"
import { OpenFlag } from "../../../kernel/tables/files.ts"
import { PAGE } from "../../../kernel/tables/store.ts"
import { chooseForFile } from "../../kernel/scene.ts"
import { Unreadable } from "../../../store/disk/disk-file.ts"
import { R, readRoots } from "../../../store/disk/root.ts"
import { badAt } from "../bad-file.ts"
import {
  filled,
  join,
  leavesOf,
  makeRoom,
  newLeaves,
  PLACES,
  remove,
  SECOND,
  settle,
  THIRD,
  VALUE,
  type Volume,
  withRoomIn,
  within,
  writeTree,
  writtenOver,
  wrongIn,
} from "../leaves.ts"
import { MemoryFile } from "../memory-file.ts"

await chooseForFile(afterAll)

/**
 * The newest tree has given up a node, and that block has something else by now. The older tree still needs it, and a power cut has left
 * the older record. So a start must not go by that one, or the files in that node are gone.
 */

const HANG_MS = 120_000

// ---- The device doesn't give what the newest record needs ----

const Part = { TOP: "top node", MAP: "map", LEAF: "joined node" } as const
type Part = (typeof Part)[keyof typeof Part]
/** A node was joined with an emptied one, and its block was written over. The device doesn't give `part` of the newest tree. */
function withBad(part: Part, node: number) {
  const { volume, blocks } = withRoomIn(node)
  const [block] = blocks as [number]
  const older = new Set(leavesOf(volume.disk).map((leaf) => leaf.block))
  const beside = within(volume, node)
  join(volume, block)
  writeTree(volume)
  const [newest] = readRoots(volume.file)
  const leaf = leavesOf(volume.disk).find(({ files }) => files.includes(beside[0]!))!
  expect(newLeaves(volume, older)).toContain(leaf.block)
  const bad = {
    [Part.TOP]: newest![R.TREE]!,
    [Part.MAP]: newest![R.MAP]!,
    [Part.LEAF]: leaf.block,
  }[part]
  return { volume, block, file: badAt(writtenOver(new MemoryFile(volume.file), block), bad) }
}
/** The files that are wrong after one look, or nothing when the volume stays closed because the device fails. It saves when it opens. */
function look(volume: Volume, file: MemoryFile): string[] | undefined {
  try {
    return wrongIn(volume, file)
  } catch (error) {
    expect(error).toBeInstanceOf(Unreadable)
    return undefined
  }
}
const CASES = PLACES.flatMap(([side, node]) =>
  Object.values(Part).map((part) => [part, side, node] as const),
)
test.each(CASES)(
  "no file is lost when the device fails once at the newest tree's %s, and the node %s an emptied one was written over",
  (part, _side, node) => {
    const { volume, file } = withBad(part, node)
    file.times = 1
    expect(look(volume, file) ?? look(volume, file)).toEqual([])
    expect(wrongIn(volume, file)).toEqual([])
  },
  HANG_MS,
)
test.each(CASES)(
  "no file is lost for good when the device doesn't give the newest tree's %s for longer, and the node %s an emptied one was written over",
  (part, side, node) => {
    const { volume, file } = withBad(part, node)
    const wrong = look(volume, file)
    // Without this leaf the rest can be used. The one behind is joined with the first node, and nothing opens without that.
    if (part === Part.LEAF && side === "before") expect(wrong!.length).toBeGreaterThan(0)
    else expect(wrong).toBeUndefined()
    file.times = 0
    expect(wrongIn(volume, file)).toEqual([])
  },
  HANG_MS,
)
test.each(PLACES)(
  "a volume opens without the newest tree's map when the node %s an emptied one is still there",
  (_side, node) => {
    const { volume, file } = withBad(Part.MAP, node)
    expect(wrongIn(volume, badAt(new MemoryFile(volume.file), file.bad))).toEqual([])
  },
  HANG_MS,
)

// ---- A node that a start would not join ----

const PAGES_OF_AN_ITEM = 64
/** The file gets another item in its node, a long one when `page` is a late one. */
function grow({ store, paths }: Volume, file: number, item: number, page: number): void {
  const handle = store.open(paths.get(file)!, OpenFlag.WRITE | OpenFlag.READ, 0)
  const at = (item * PAGES_OF_AN_ITEM + page) * PAGE
  expect(store.write(handle, new Uint8Array(PAGE).fill(VALUE), at)).toBe(PAGE)
  store.close(handle)
  expect(store.sync()).toBe(0)
}
/**
 * In memory a node knows where its last item came in, so a file that grows splits it there. A start doesn't know that and splits it in
 * the middle. The small half is joined with the node before it here, and in a start it is too large for that.
 */
function withGrown() {
  const volume = filled()
  makeRoom(volume, SECOND)
  const files = within(volume, THIRD)
  const [first, second, third, grows] = files as [number, number, number, number]
  for (const one of files.slice(-2)) grow(volume, one, 1, PAGES_OF_AN_ITEM - 1)
  grow(volume, grows, 1, 0)
  settle(volume)
  const { block } = leavesOf(volume.disk)[SECOND]!
  grow(volume, grows, 2, PAGES_OF_AN_ITEM - 1)
  for (const one of [first, second, third]) remove(volume, one)
  expect(volume.store.sync()).toBe(0)
  writeTree(volume)
  expect(leavesOf(volume.disk).some((leaf) => leaf.block === block)).toBe(false)
  // These are longer than what is compared.
  for (const one of files.slice(-2).concat(grows)) volume.paths.delete(one)
  return { volume, block }
}
test(
  "no file is lost when a start doesn't join a node that was joined, and it was written over",
  () => {
    const { volume, block } = withGrown()
    const left = writtenOver(new MemoryFile(volume.file), block)
    expect(wrongIn(volume, left)).toEqual([])
  },
  HANG_MS,
)
