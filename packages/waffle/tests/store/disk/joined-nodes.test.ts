import { afterAll, expect, test } from "bun:test"
import { check } from "../../kernel/audit/store.ts"
import { chooseForFile } from "../../kernel/scene.ts"
import {
  FIRST,
  foldersIn,
  FOURTH,
  type How,
  HURT,
  isAgreed,
  join,
  leavesOf,
  newLeaves,
  pathsIn,
  PLACES,
  remove,
  SECOND,
  SIZES,
  THIRD,
  VALUE,
  withRoomIn,
  within,
  writeTree,
  writtenOver,
  wrongIn,
} from "../leaves.ts"
import { MemoryFile } from "../memory-file.ts"
import { mounted } from "../mounted.ts"
import { put } from "../one-value.ts"

await chooseForFile(afterAll)

/**
 * A start goes by the older root record. The newer one can lead to a tree that has joined two nodes. The older tree still needs the
 * one that has gone, and after a power cut that block can have something else by then.
 */

const HANG_MS = 120_000

const WAYS = Object.keys(HURT) as How[]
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
