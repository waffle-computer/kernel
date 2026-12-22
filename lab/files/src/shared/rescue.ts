import { FileType, ROOT_INO } from "../store.ts"
import { checksum } from "./checksum.ts"
import { Damaged, VolumeError } from "./damage.ts"
import { SharedDisk } from "./disk.ts"
import type { DiskFile } from "./disk-file.ts"
import { failForGood } from "./disk-state.ts"
import { firstPageOf, Index, Item } from "./index.ts"
import { Head, type Layout, PAGE } from "./layout.ts"
import { NameCache } from "./names.ts"
import { N, NODE_WORDS, TreeNode } from "./node.ts"
import { Saved, SavedName, TYPE_SHIFT } from "./records.ts"
import { R, readRoot, Root } from "./root.ts"
import { type LogPlace, SegmentLog } from "./segment-log.ts"
import { SharedStore } from "./shared-store.ts"
import { Space } from "./space.ts"
import { Tree } from "./tree.ts"
import { idOf, logPlace, startIndex } from "./volume.ts"

/** What a rescued volume does not have any more. */
export interface Missing {
  /** Nodes of the tree that cannot be read. Each held some 30 files, or more names. */
  nodes: number
  /** The log was damaged in the middle. All commits after that place are missing. */
  isLogCut: boolean
  /** Names whose file is missing, and files whose directory is. Those are in `lost+found` under their numbers. */
  namesWithoutFile: number
  filesWithoutName: number
}
type Key = readonly [file: number, kind: number, arg: number]
/** Items from the first key on, and before the second one, are lost. */
interface Hole { readonly from: Key; readonly to: Key }
const isBelow = (a: Key, b: Key): boolean => (a[0] - b[0] || a[1] - b[1] || a[2] - b[2]) < 0
const START: Key = [0, 0, 0]
const END: Key = [Infinity, 0, 0]
/** Holds a root record, so nothing in it ever has the checksum 0 of its place. Reading it as contents is an error. */
const UNREADABLE = 1
const LOST_AND_FOUND = "lost+found"
const DIRECTORY_MODE = (FileType.DIR << TYPE_SHIFT) | 0o755

const readOnly = (): never => {
  throw new DOMException("a rescued volume is never written to", "NoModificationAllowedError")
}

/**
 * Open what can still be read of a volume that `openVolume` calls damaged, so that it can be copied out. Nothing is
 * written, and every change that a program tries fails. Contents are checked when they are read, as always. Throws when
 * neither root record is whole.
 */
export function rescueVolume(memory: SharedArrayBuffer, at: Layout, owner: number, file: DiskFile): { disk: SharedDisk; missing: Missing } {
  const fixed: DiskFile = { read: (into, options) => file.read(into, options), getSize: () => file.getSize(), close: () => file.close(), write: readOnly, truncate: readOnly, flush: readOnly }
  const words = readRoot(fixed)
  if (!words) throw new Damaged("there is nothing in it")
  SharedStore.format(memory, at, false)
  const missing: Missing = { nodes: 0, isLogCut: false, namesWithoutFile: 0, filesWithoutName: 0 }
  // Into a new tree in memory, which can take changes wherever the one on disk has holes.
  const index = new Index(Tree.inMemory())
  const holes: Hole[] = []
  if (words[R.TREE] !== 0) startIndex(index, words)
  if (words[R.TREE] !== 0) copyNode(fixed, index.tree, [words[R.TREE]!, words[R.TREE_SUM]!], { from: START, to: END }, holes)
  missing.nodes = holes.length
  for (const hole of holes) markLost(index.tree, hole)
  readLog(fixed, words, index, missing)
  mend(index, missing)
  NameCache.mount(index, memory, at)
  const space = new Space(fixed)
  const place: LogPlace = { segment: 1, at: 0, group: 0, sum: 0 }
  const disk = new SharedDisk(memory, at, owner, {
    space, index, log: new SegmentLog(space, idOf(words), place), root: new Root(fixed, words, false), mapBlocks: [], leftovers: new Int32Array(0), isNew: false, repeat: readOnly,
  })
  const w = new Int32Array(memory, at.base * 4)
  w[Head.DURABLE] = 1
  failForGood(w)
  return { disk, missing }
}

/** Put all items of a node and those below it in `to`. `range` is where its keys lie. */
function copyNode(file: DiskFile, to: Tree, [block, sum]: readonly [number, number], range: Hole, holes: Hole[]): void {
  const words = new Int32Array(NODE_WORDS)
  file.read(new Uint8Array(words.buffer), { at: block * PAGE })
  const node = checksum(words, 0, NODE_WORDS, block) === sum ? TreeNode.of(words) : undefined
  if (!node) {
    holes.push(range)
    return
  }
  const keyAt = (i: number): Key => (i < node.count ? [node.fileAt(i), node.kindAt(i), node.argAt(i)] : range.to)
  for (let i = 0; i < node.count; i++) {
    const from = node.valueAt(i)
    if (words[N.LEVEL]! > 0) {
      copyNode(file, to, [words[from]!, words[from + 1]!], { from: keyAt(i), to: keyAt(i + 1) }, holes)
      continue
    }
    to.put(node.fileAt(i), node.kindAt(i), node.argAt(i), node.lengthAt(i))
    to.words.set(words.subarray(from, from + node.lengthAt(i)), to.at)
  }
}

/**
 * One file can have its inode before a hole and the places of its contents in it. Without this, those would read as
 * zeros. All other files with items in a hole have lost their inode too.
 */
function markLost(tree: Tree, { from, to }: Hole): void {
  const [file] = from
  if (!tree.find(file, Item.INODE, 0)) return
  const inode = new Int32Array(Saved.WORDS)
  inode.set(tree.words.subarray(tree.at, tree.at + tree.length))
  const type = inode[Saved.MODE]! >>> TYPE_SHIFT
  const isLost = (kind: number, arg: number): boolean => !isBelow([file, kind, arg], from) && isBelow([file, kind, arg], to)
  if (type === FileType.LINK && isLost(Item.TEXT, 0)) tree.remove(file, Item.INODE, 0)
  if (type !== FileType.FILE) return
  const pages = Math.ceil((inode[Saved.SIZE_HIGH]! * 2 ** 32 + (inode[Saved.SIZE]! >>> 0)) / PAGE)
  for (let stretch = 0; firstPageOf(stretch) < pages; stretch++) {
    if (!isLost(Item.BLOCKS, stretch)) continue
    const count = Math.min(firstPageOf(1), pages - firstPageOf(stretch))
    tree.put(file, Item.BLOCKS, stretch, count * 2)
    for (let i = 0; i < count; i++) tree.words.set([UNREADABLE, 0], tree.at + i * 2)
  }
}

function readLog(file: DiskFile, root: Int32Array, index: Index, missing: Missing): void {
  const blocks = { placed: () => {}, freed: () => {} }
  try {
    const { here } = SegmentLog.read(file, idOf(root), logPlace(root), (group) => index.apply(group, blocks), () => true)
    missing.isLogCut = here.group < root[R.LOG_SAVED]!
  } catch (error) {
    if (!(error instanceof VolumeError)) throw error
    missing.isLogCut = true
  }
}

/** Make names and files fit together again: every name leads to a file, and every file has a name or was already deleted. */
function mend(index: Index, missing: Missing): void {
  const { tree } = index
  const inodes = new Map<number, Int32Array>()
  const names: { directory: number; cookie: number; child: number; isDirectory: boolean }[] = []
  tree.scan(ROOT_INO, Item.INODE, 0, (file, kind, arg, words, at, length) => {
    if (kind === Item.INODE) {
      const inode = new Int32Array(Saved.WORDS)
      inode.set(words.subarray(at, at + length))
      inodes.set(file, inode)
    }
    if (kind === Item.NAME) names.push({ directory: file, cookie: arg, child: words[at + SavedName.CHILD]!, isDirectory: words[at + SavedName.LENGTH]! >>> TYPE_SHIFT === FileType.DIR })
    return true
  })
  for (const file of new Set([ROOT_INO].concat(names.map((name) => name.directory)))) if (!inodes.has(file)) inodes.set(file, emptyDirectory())
  const named = new Map<number, number>()
  const count = (file: number, word: number): void => void inodes.get(file)![word]!++
  const isDirectory = (file: number): boolean => inodes.get(file)![Saved.MODE]! >>> TYPE_SHIFT === FileType.DIR
  for (const [file, inode] of inodes) {
    if (isDirectory(file)) inode[Saved.COUNT] = 0
    // Files that were deleted while they were open stay as they are, without a name.
    if (inode[Saved.NLINK] !== 0) inode[Saved.NLINK] = isDirectory(file) ? 2 : 0
    else named.set(file, 0)
  }
  const place = (directory: number, child: number): void => {
    named.set(child, directory)
    count(directory, Saved.COUNT)
    if (!isDirectory(child)) return count(child, Saved.NLINK)
    count(directory, Saved.NLINK)
    inodes.get(child)![Saved.PARENT] = directory
  }
  for (const { directory, cookie, child } of names) {
    if (inodes.has(child) && !(isDirectory(child) && named.has(child))) {
      place(directory, child)
      continue
    }
    missing.namesWithoutFile++
    tree.remove(directory, Item.NAME, cookie)
  }
  const homeless = Array.from(inodes.keys()).filter((file) => file !== ROOT_INO && !named.has(file))
  missing.filesWithoutName = homeless.length
  if (homeless.length > 0) {
    const shelter = index.nextFile++
    inodes.set(shelter, emptyDirectory())
    const add = (directory: number, child: number, name: string): void => {
      const cookie = Math.max(inodes.get(directory)![Saved.COOKIE]!, 2) + 1
      inodes.get(directory)![Saved.COOKIE] = cookie
      putName(tree, directory, cookie, child, inodes.get(child)![Saved.MODE]! >>> TYPE_SHIFT, name)
      place(directory, child)
    }
    add(ROOT_INO, shelter, LOST_AND_FOUND)
    for (const file of homeless) add(shelter, file, `#${file}`)
  }
  for (const [file, inode] of inodes) {
    tree.put(file, Item.INODE, 0, Saved.WORDS)
    tree.words.set(inode, tree.at)
  }
}

function emptyDirectory(): Int32Array {
  const inode = new Int32Array(Saved.WORDS)
  inode[Saved.MODE] = DIRECTORY_MODE
  inode[Saved.NLINK] = 2
  // Later names of a directory that lost its inode may have any cookie.
  inode[Saved.COOKIE] = 1 << 30
  return inode
}

function putName(tree: Tree, directory: number, cookie: number, child: number, type: number, name: string): void {
  const bytes = new Uint8Array(Math.ceil(name.length / 4) * 4)
  new TextEncoder().encodeInto(name, bytes)
  const words = new Int32Array(bytes.buffer)
  tree.put(directory, Item.NAME, cookie, SavedName.NAME + words.length)
  tree.words[tree.at + SavedName.CHILD] = child
  tree.words[tree.at + SavedName.LENGTH] = (type << TYPE_SHIFT) | name.length
  tree.words.set(words, tree.at + SavedName.NAME)
}
