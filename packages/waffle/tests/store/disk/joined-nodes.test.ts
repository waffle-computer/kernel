import { afterAll, expect, test } from "bun:test"
import { check, newStat, PAGE } from "../../kernel/core.ts"
import { chooseForFile } from "../../kernel/scene.ts"
import type { SharedDisk } from "../../../store/disk/disk.ts"
import { APART } from "../../../store/disk/flushes.ts"
import { leadsToSame, readRoots } from "../../../store/disk/root.ts"
import { badAt } from "../bad-file.ts"
import { MemoryFile } from "../memory-file.ts"
import { type Mounted, mounted } from "../mounted.ts"
import { put, valueOf } from "../one-value.ts"

await chooseForFile(afterAll)

/**
 * A start goes by the older root record. The newer one can lead to a tree that has joined two nodes. The older tree still needs the
 * one that has gone, and after a power cut that block can have something else by then.
 */
const SIZES = { inodes: 1024, pages: 512 }
const FILES = 300
/** A folder can only be read with the inodes of all files in it. */
const FOLDER = 30
/** So little is in use of a node that another one can be joined with it, and it does not look for one itself. */
const HAS_ROOM = 420
const NEVER = 1 << 30
const HANG_MS = 120_000

/** Gives a node something that nobody has written there. */
function writtenOver(file: MemoryFile, block: number): MemoryFile {
  file.data.fill(7, block * PAGE, (block + 1) * PAGE)
  return file
}
const HURT = { "written over": writtenOver, unreadable: badAt } as const
type How = keyof typeof HURT

interface Leaf {
  readonly block: number
  readonly used: number
  readonly files: readonly number[]
}
function leavesOf({ index }: SharedDisk): Leaf[] {
  const leaves: Leaf[] = []
  index.tree.each((node) => {
    if (node.level > 0) return
    const files = Array.from({ length: node.count }, (_, i) => node.fileAt(i))
    leaves.push({ block: node.block, used: node.used, files })
  })
  return leaves
}

interface Volume extends Mounted {
  readonly file: MemoryFile
  /** By their number, which is where the tree has them. */
  readonly paths: Map<number, string>
}
const VALUE = 5
const folderOf = (i: number): string => `/folder-${Math.floor(i / FOLDER)}`
function filled(): Volume {
  const file = new MemoryFile()
  const { store, disk } = mounted(file, SIZES)
  const paths = new Map<number, string>()
  const stat = newStat()
  // The folders come later, so their names have a place behind all files. Nothing but files is in most nodes.
  for (let i = 0; i < FILES; i++) put(store, `/${i}`, VALUE)
  for (let i = 0; i < FILES; i++) {
    const folder = folderOf(i)
    if (i % FOLDER === 0) expect(store.mkdir(folder, 0o755)).toBe(0)
    const path = `${folder}/${i}`
    expect(store.rename(`/${i}`, path)).toBe(0)
    expect(store.stat(path, true, stat)).toBe(0)
    paths.set(stat.ino, path)
  }
  save(store)
  return { file, store, disk, paths }
}
function save(store: Volume["store"]): void {
  expect(put(store, "/other", VALUE)).toBe(PAGE)
  expect(store.sync()).toBe(0)
}
/** The files that have everything in this node. */
function within({ disk, paths }: Volume, i: number): number[] {
  const leaves = leavesOf(disk)
  const others = new Set(leaves.flatMap(({ files }, other) => (other === i ? [] : files)))
  return Array.from(new Set(leaves[i]!.files)).filter(
    (file) => paths.has(file) && !others.has(file),
  )
}
function remove({ store, paths }: Volume, file: number): void {
  expect(store.unlink(paths.get(file)!)).toBe(0)
  paths.delete(file)
}
/** Take files away until a neighbour fits in here. */
function makeRoom(volume: Volume, i: number): void {
  for (const file of within(volume, i).slice(1, -1)) {
    if (leavesOf(volume.disk)[i]!.used < HAS_ROOM) return
    remove(volume, file)
    expect(volume.store.sync()).toBe(0)
  }
}
const isAgreed = ({ file }: Volume): boolean => {
  const [newest, older] = readRoots(file)
  return leadsToSame(newest!, older!)
}
/** Write a tree, and stop as soon as the newest root record leads there. The older one follows some flushes later. */
function writeTree(volume: Volume): void {
  const { store, disk } = volume
  const { checkpoints } = disk
  disk.checkpointAt = 0
  while (disk.checkpoints === checkpoints) if (!disk.step()) save(store)
  disk.checkpointAt = NEVER
  if (isAgreed(volume)) save(store)
  expect(isAgreed(volume)).toBe(false)
}
/** From now on both records lead to the tree as it is. */
function settle(volume: Volume): void {
  writeTree(volume)
  for (let i = 0; i < 3 * APART; i++) save(volume.store)
  expect(isAgreed(volume)).toBe(true)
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

const [SECOND, FOURTH] = [1, 3]
/** Both root records lead to a tree with these nodes, and each has room for a neighbour. */
function withRoomIn(...nodes: readonly number[]) {
  const volume = filled()
  for (const node of nodes) makeRoom(volume, node)
  settle(volume)
  const leaves = leavesOf(volume.disk)
  return { volume, blocks: nodes.map((node) => leaves[node]!.block) }
}
/** The folders with a file in this node. */
function foldersIn({ disk, paths }: Volume, block: number): Set<string> {
  const { files } = leavesOf(disk).find((leaf) => leaf.block === block)!
  return new Set(files.flatMap((file) => paths.get(file)?.split("/")[1] ?? []))
}
const pathsIn = ({ paths }: Volume, folders: Set<string>): string[] =>
  Array.from(paths.values()).filter((path) => folders.has(path.split("/")[1]!))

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

test("only the folders with a file in a joined node are lost when that is unreadable, and the newer tree is not on the disk", () => {
  const { volume, blocks } = withRoomIn(SECOND)
  const [block] = blocks as [number]
  const folders = foldersIn(volume, block)
  const older = new Set(leavesOf(volume.disk).map((leaf) => leaf.block))
  join(volume, block)
  writeTree(volume)
  const file = new MemoryFile(volume.file)
  const newer = leavesOf(volume.disk).filter((leaf) => leaf.block !== 0 && !older.has(leaf.block))
  expect(newer.length).toBeGreaterThan(0)
  for (const leaf of newer) writtenOver(file, leaf.block)
  expect(wrongIn(volume, badAt(file, block))).toEqual(pathsIn(volume, folders))
})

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
