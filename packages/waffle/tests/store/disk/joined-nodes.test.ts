import { afterAll, expect, test } from "bun:test"
import { check } from "../../kernel/core.ts"
import { chooseForFile } from "../../kernel/scene.ts"
import {
  filled,
  foldersIn,
  type How,
  HURT,
  isAgreed,
  leavesOf,
  newLeaves,
  pathsIn,
  remove,
  save,
  settle,
  SIZES,
  VALUE,
  type Volume,
  within,
  writeTree,
  writtenOver,
} from "../leaves.ts"
import { MemoryFile } from "../memory-file.ts"
import { mounted } from "../mounted.ts"
import { put, valueOf } from "../one-value.ts"

await chooseForFile(afterAll)

/**
 * A start goes by the older root record. The newer one can lead to a tree that has joined two nodes. The older tree still needs the
 * one that has gone, and after a power cut that block can have something else by then.
 */

/** So little is in use of a node that another one can be joined with it, and it does not look for one itself. */
const HAS_ROOM = 420
const HANG_MS = 120_000

/** Take files away until a neighbour fits in here. */
function makeRoom(volume: Volume, i: number): void {
  for (const file of within(volume, i).slice(1, -1)) {
    if (leavesOf(volume.disk)[i]!.used < HAS_ROOM) return
    remove(volume, file)
    expect(volume.store.sync()).toBe(0)
  }
}
/**
 * Take all files but one out of a node, in one commit, so that it is joined with this one. That is the node behind this one. Only the
 * first node has none before it, so it is joined with the one behind it.
 */
function join(volume: Volume, block: number): void {
  const at = leavesOf(volume.disk).findIndex((leaf) => leaf.block === block)
  for (const file of within(volume, at === 1 ? 0 : at + 1).slice(1)) remove(volume, file)
  expect(volume.store.sync()).toBe(0)
  expect(leavesOf(volume.disk).some((leaf) => leaf.block === block)).toBe(false)
}
/** The files that a mount of `file` does not have as they were saved. It can save more. */
function wrongIn({ paths }: Volume, file: MemoryFile): string[] {
  const { store, disk } = mounted(file, SIZES)
  expect(disk.loss).toBeUndefined()
  save(store)
  return Array.from(paths.values()).filter((path) => valueOf(store, path) !== VALUE)
}

const [FIRST, SECOND, THIRD, FOURTH] = [0, 1, 2, 3]
/** Both root records lead to a tree with these nodes, and each has room for a neighbour. */
function withRoomIn(...nodes: readonly number[]) {
  const volume = filled()
  for (const node of nodes) makeRoom(volume, node)
  settle(volume)
  const leaves = leavesOf(volume.disk)
  return { volume, blocks: nodes.map((node) => leaves[node]!.block) }
}

const WAYS = Object.keys(HURT) as How[]
const PLACES = [
  ["behind", SECOND],
  ["before", FOURTH],
] as const
test.each(PLACES.flatMap(([side, node]) => WAYS.map((how) => [side, how, node] as const)))(
  "no file is lost when the node %s an emptied one was joined with it, and is %s in the older tree",
  (_side, how, node) => {
    const { volume, blocks } = withRoomIn(node)
    const [block] = blocks as [number]
    join(volume, block)
    writeTree(volume)
    const { store } = mounted(new MemoryFile(volume.file), SIZES)
    expect(check(store)).toEqual([])
    expect(wrongIn(volume, HURT[how](new MemoryFile(volume.file), block))).toEqual([])
  },
  HANG_MS,
)

/** `isBefore`: the node is like that before the mount that empties the one beside it. So it is not joined, and both trees have it. */
test.each(WAYS.flatMap((how) => [false, true].map((isBefore) => [how, isBefore] as const)))(
  "no more is lost when a node is %s, and part of the newer tree is not on the disk (before the neighbour was emptied: %p)",
  (how, isBefore) => {
    const { volume: first, blocks } = withRoomIn(SECOND)
    const [block] = blocks as [number]
    const folders = foldersIn(first, block)
    const older = new Set(leavesOf(first.disk).map((leaf) => leaf.block))
    const emptied = within(first, FIRST)
    const saved = [THIRD, FOURTH].map((node) => within(first, node)[0]!)
    const start = isBefore ? HURT[how](new MemoryFile(first.file), block) : first.file
    const volume = isBefore ? { ...first, file: start, ...mounted(start, SIZES) } : first
    for (const file of emptied.slice(1)) remove(volume, file)
    for (const file of saved) put(volume.store, volume.paths.get(file)!, VALUE)
    expect(volume.store.sync()).toBe(0)
    writeTree(volume)

    // The log has all of this too, so the older tree lacks one node and the newer one more.
    const lost = newLeaves(volume, older)
    expect(lost.length).toBeGreaterThan(1)
    const left = lost.reduce(writtenOver, new MemoryFile(volume.file))
    expect(wrongIn(volume, HURT[how](left, block))).toEqual(pathsIn(volume, folders))
  },
  HANG_MS,
)

test.each(WAYS)(
  "a node that is %s in both trees costs only the folders with a file in it, when a neighbour was emptied since",
  (how) => {
    const { volume, blocks } = withRoomIn(SECOND)
    const [block] = blocks as [number]
    writeTree(volume)
    const folders = foldersIn(volume, block)
    join(volume, block)
    expect(isAgreed(volume)).toBe(false)
    const wrong = wrongIn(volume, HURT[how](new MemoryFile(volume.file), block))
    expect(wrong).toEqual(pathsIn(volume, folders))
  },
  HANG_MS,
)

test.each([
  ["written over", "unreadable"],
  ["unreadable", "written over"],
] as const)(
  "no more is lost when a joined node is %s in the older tree, and another one is %s in both",
  (inOlder, inBoth) => {
    const { volume, blocks } = withRoomIn(SECOND, FOURTH)
    const [stays, goes] = blocks as [number, number]
    join(volume, goes)
    writeTree(volume)
    const folders = foldersIn(volume, stays)
    join(volume, stays)
    expect(isAgreed(volume)).toBe(false)
    const file = HURT[inOlder](new MemoryFile(volume.file), goes)
    expect(wrongIn(volume, HURT[inBoth](file, stays))).toEqual(pathsIn(volume, folders))
  },
  HANG_MS,
)
