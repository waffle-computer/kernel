/** Volumes with files in every node of the tree, and what a test needs to hurt one of those nodes. */
import { expect } from "bun:test"
import { newStat } from "../../kernel/tables/files.ts"
import { PAGE } from "../../kernel/tables/store.ts"
import type { SharedDisk } from "../../store/disk/disk.ts"
import type { Emptied } from "../../store/disk/emptied.ts"
import { APART } from "../../store/disk/flushes.ts"
import type { TreeNode } from "../../store/disk/node.ts"
import { leadsToSame, R, readRoots } from "../../store/disk/root.ts"
import { SEGMENT } from "../../store/disk/space.ts"
import { badAt } from "./bad-file.ts"
import { MemoryFile } from "./memory-file.ts"
import { type Mounted, mounted } from "./mounted.ts"
import { put, valueOf } from "./one-value.ts"
import type { Programs } from "./programs.ts"

export const SIZES = { inodes: 1024, pages: 512 }
const FILES = 300
/** For `checkpointAt`: no tree by itself. */
export const NEVER = 1 << 30

/** Gives a node something that nobody has written there. */
export function writtenOver(file: MemoryFile, block: number): MemoryFile {
  file.data.fill(7, block * PAGE, (block + 1) * PAGE)
  return file
}
export const HURT = { "written over": writtenOver, unreadable: badAt } as const
export type How = keyof typeof HURT

interface Leaf {
  readonly block: number
  readonly used: number
  readonly files: readonly number[]
}
export function leavesOf({ index }: SharedDisk): Leaf[] {
  const leaves: Leaf[] = []
  index.tree.each((node) => {
    if (node.level > 0) return
    const files = Array.from({ length: node.count }, (_, i) => node.fileAt(i))
    leaves.push({ block: node.block, used: node.used, files })
  })
  return leaves
}

export interface Volume extends Mounted {
  readonly file: MemoryFile
  /** By their number, which is where the tree has them. */
  readonly paths: Map<number, string>
}
export const VALUE = 5
/** Of files that two nodes have something of. */
const EDGES = "/edges"
/** So many files are older than the folder that a start has put in the place of another one. With them it is in the third node. */
const BEFORE_EMPTIED = 80
/**
 * A folder can only be read with the inodes of all files in it. So the files of each node have their own. The folders come after all
 * files, so nothing but files is in most nodes. The folder that is `emptied` was given away by one start already, and has something in it
 * again. So its inode stands between those of files.
 */
export function filled(emptied?: Emptied): Volume {
  const file = new MemoryFile()
  const first = mounted(file, SIZES)
  for (let i = 0; i < BEFORE_EMPTIED; i++) put(first.store, `/${i}`, VALUE)
  const now = emptied ? startedAgain(file, first.store, emptied) : first
  const volume = { file, ...now, paths: new Map<number, string>() }
  const { store, disk, paths } = volume
  const stat = newStat()
  const move = (from: string, to: string): void => {
    expect(store.rename(from, to)).toBe(0)
    expect(store.stat(to, true, stat)).toBe(0)
    paths.set(stat.ino, to)
  }
  for (let i = BEFORE_EMPTIED; i < FILES; i++) put(store, `/${i}`, VALUE)
  expect(store.mkdir(EDGES, 0o755)).toBe(0)
  for (let i = 0; i < FILES; i++) move(`/${i}`, `${EDGES}/${i}`)
  save(store)
  for (const node of leavesOf(disk).keys()) {
    const files = within(volume, node)
    if (files.length > 0) expect(store.mkdir(`/${node}`, 0o755)).toBe(0)
    for (const one of files) move(paths.get(one)!, `/${node}/${one}`)
  }
  save(store)
  return volume
}
function startedAgain(file: MemoryFile, store: Programs, emptied: Emptied): Mounted {
  const fill = (programs: Programs, name: string): void => {
    expect(put(programs, `/${emptied.name}/${name}`, VALUE)).toBe(PAGE)
    expect(programs.sync()).toBe(0)
  }
  expect(store.mkdir(`/${emptied.name}`, emptied.mode)).toBe(0)
  fill(store, "old")
  const next = mounted(file, SIZES, emptied)
  fill(next.store, "new")
  return next
}
export function save(store: Volume["store"]): void {
  expect(put(store, "/other", VALUE)).toBe(PAGE)
  expect(store.sync()).toBe(0)
}
/** The files that have everything in this node. */
export function within({ disk, paths }: Volume, i: number): number[] {
  const leaves = leavesOf(disk)
  const others = new Set(leaves.flatMap(({ files }, other) => (other === i ? [] : files)))
  return Array.from(new Set(leaves[i]!.files)).filter(
    (file) => paths.has(file) && !others.has(file),
  )
}
export function remove({ store, paths }: Volume, file: number): void {
  expect(store.unlink(paths.get(file)!)).toBe(0)
  paths.delete(file)
}
export const isAgreed = ({ file }: Volume): boolean => {
  const [newest, older] = readRoots(file)
  return leadsToSame(newest!, older!)
}
/**
 * Write a tree, and stop as soon as the newest root record leads there. The older one follows some flushes later. `meanwhile`: when a
 * part of it is written.
 */
export function writeTree(volume: Volume, meanwhile: () => void = () => {}): void {
  const { store, disk } = volume
  const { checkpoints } = disk
  disk.checkpointAt = 0
  disk.step()
  meanwhile()
  while (disk.checkpoints === checkpoints) if (!disk.step()) save(store)
  disk.checkpointAt = NEVER
  if (isAgreed(volume)) save(store)
  expect(isAgreed(volume)).toBe(false)
}
/** A new tree is written, and the disk has no commit after it any more. Only the newest root record says that some were saved. */
export function toldByNewest(volume: Volume): MemoryFile {
  const { disk, store } = volume
  const from = disk.log.place
  writeTree(volume, () => save(store))
  const to = disk.log.place
  expect(to.segment).toBe(from.segment)
  const file = new MemoryFile(volume.file)
  file.data.fill(0, from.segment * SEGMENT + from.at, to.segment * SEGMENT + to.at)
  const [newest, older] = readRoots(file) as [Int32Array, Int32Array]
  const saysSo = [newest, older].map((root) => root[R.LOG_SAVED]! > newest[R.LOG_GROUP]!)
  expect(saysSo).toEqual([true, false])
  return file
}
/** The disk without the commit that `work` begins with. */
export function withoutNext({ disk, file }: Volume, work: () => void): MemoryFile {
  const { segment, at } = disk.log.place
  work()
  const left = new MemoryFile(file)
  left.data[segment * SEGMENT + at + 40]! ^= 1
  return left
}
/** The disk without the next commit, but with the one after it. */
export const lostOne = (volume: Volume): MemoryFile =>
  withoutNext(volume, () => {
    save(volume.store)
    save(volume.store)
  })
/** From now on both records lead to the tree as it is. */
export function settle(volume: Volume): void {
  writeTree(volume)
  for (let i = 0; i < 3 * APART; i++) save(volume.store)
  expect(isAgreed(volume)).toBe(true)
}
/** The folders with a file in this node. */
export function foldersIn({ disk, paths }: Volume, block: number): Set<string> {
  const { files } = leavesOf(disk).find((leaf) => leaf.block === block)!
  return new Set(files.flatMap((file) => paths.get(file)?.split("/")[1] ?? []))
}
export const pathsIn = ({ paths }: Volume, folders: Set<string>): string[] =>
  Array.from(paths.values()).filter((path) => folders.has(path.split("/")[1]!))

/** The leaves of the newest tree that are not in the older one. They are all in memory: it has just been written. */
export function newLeaves({ disk }: Volume, older: ReadonlySet<number>): number[] {
  const blocks: number[] = []
  const go = (node: TreeNode): void => {
    if (node.level === 0 && node.block !== 0 && !older.has(node.block)) blocks.push(node.block)
    for (const kid of node.kids ?? []) if (kid) go(kid)
  }
  go(disk.index.tree.top)
  return blocks
}

// ---- Nodes that are joined ----

/** So little is in use of a node that another one can be joined with it, and it does not look for one itself. */
const HAS_ROOM = 420
/** Take files away until a neighbour fits in here. */
export function makeRoom(volume: Volume, i: number): void {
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
export function join(volume: Volume, block: number): void {
  const at = leavesOf(volume.disk).findIndex((leaf) => leaf.block === block)
  for (const file of within(volume, at === 1 ? 0 : at + 1).slice(1)) remove(volume, file)
  expect(volume.store.sync()).toBe(0)
  expect(leavesOf(volume.disk).some((leaf) => leaf.block === block)).toBe(false)
}
/** The files that a mount does not have as they were saved. It can save more. */
export function wrongWith({ paths }: Volume, { store }: Mounted): string[] {
  save(store)
  return Array.from(paths.values()).filter((path) => valueOf(store, path) !== VALUE)
}
/** The same for a new mount of `file`, which tells of no loss. */
export function wrongIn(volume: Volume, file: MemoryFile): string[] {
  const mount = mounted(file, SIZES)
  expect(mount.disk.loss).toBeUndefined()
  return wrongWith(volume, mount)
}

export const [FIRST, SECOND, THIRD, FOURTH] = [0, 1, 2, 3]
/** Where a node is, seen from the one that `join` empties. */
export const PLACES = [
  ["behind", SECOND],
  ["before", FOURTH],
] as const
/** Both root records lead to a tree with these nodes, and each has room for a neighbour. */
export const withRoomIn = (...nodes: readonly number[]) => makeRoomIn(filled(), nodes)
export function makeRoomIn(volume: Volume, nodes: readonly number[]) {
  for (const node of nodes) makeRoom(volume, node)
  settle(volume)
  const leaves = leavesOf(volume.disk)
  return { volume, blocks: nodes.map((node) => leaves[node]!.block) }
}
