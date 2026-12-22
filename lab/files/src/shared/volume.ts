import { ROOT_INO } from "../store.ts"
import { checksum } from "./checksum.ts"
import { Damaged } from "./damage.ts"
import { SharedDisk, type Volume } from "./disk.ts"
import { type DiskFile, HandleLost } from "./disk-file.ts"
import { contentsLeft, Index, Item, type Run } from "./index.ts"
import { Head, type Layout, NO_CUT, PAGE, PAGE_WORDS } from "./layout.ts"
import { NameCache } from "./names.ts"
import { NODE_WORDS, TreeNode } from "./node.ts"
import { putInode, Record, TIME_WORDS, Words } from "./records.ts"
import { firstRoot, R, readRoot, Root } from "./root.ts"
import { type LogId, type LogPlace, SegmentLog } from "./segment-log.ts"
import { SharedStore } from "./shared-store.ts"
import { SEGMENT_BLOCKS, Space, writeAll } from "./space.ts"
import { readMap } from "./space-map.ts"
import { type NodeReader, Tree } from "./tree.ts"

/**
 * The disk Worker's part of opening a volume, which is one file: get `memory` ready for it, or make it new. Reads the log
 * and what that changes in the tree, and of the contents only those that came with the last commit. Names come when a
 * program needs them. May make the file longer, but writes nothing. Throws a `VolumeError` for a
 * file that is something else, or damaged, or of a version it does not know.
 */
export function openVolume(memory: SharedArrayBuffer, at: Layout, owner: number, file: DiskFile): SharedDisk {
  SharedStore.format(memory, at, false)
  const w = new Int32Array(memory, at.base * 4)
  const words = readRoot(file)
  const found = words ? mount(file, words) : create(file)
  const leftovers = new Words()
  if (found.index.tree.find(ROOT_INO, Item.INODE, 0)) NameCache.mount(found.index, memory, at)
  else putInode(leftovers, w, new Float64Array(memory, at.base * 4), at, ROOT_INO, NO_CUT)
  for (const file of found.index.orphans()) leftovers.push(Record.DROP, file)
  w[Head.DURABLE] = 1
  return new SharedDisk(memory, at, owner, { ...found, leftovers: leftovers.taken() })
}

type Found = Omit<Volume, "leftovers">
/** Where a mount begins to read the log. */
export const logPlace = (root: Int32Array): LogPlace => ({
  segment: Math.floor(root[R.LOG_BLOCK]! / SEGMENT_BLOCKS), at: (root[R.LOG_BLOCK]! % SEGMENT_BLOCKS) * PAGE,
  group: root[R.LOG_GROUP]!, sum: root[R.LOG_SUM]!,
})
/** The tree that a root record names does not say itself which numbers files had that are gone. */
export const startIndex = (index: Index, root: Int32Array): void => index.startFrom(root[R.NEXT_FILE]!, root.subarray(R.LATEST, R.LATEST + TIME_WORDS))
export const idOf = (root: Int32Array): LogId => [root[R.VOLUME]!, root[R.VOLUME + 1]!]

function create(file: DiskFile): Found {
  const space = new Space(file)
  const segment = space.takeSegment()
  space.freeSegment(segment)
  const words = firstRoot(segment * SEGMENT_BLOCKS)
  const log = new SegmentLog(space, idOf(words), { segment, at: 0, group: 0, sum: 0 })
  const tree = new Tree(readNode(file), TreeNode.empty(0), 1)
  const root = new Root(file, words, true)
  return { space, log, index: new Index(tree), root, mapBlocks: [], isNew: true, repeat: (unlogged) => repeat(file, root, log, unlogged) }
}

function mount(file: DiskFile, words: Int32Array): Found {
  const space = new Space(file)
  const mapBlocks = readMap(file, space, { block: words[R.MAP]!, sum: words[R.MAP_SUM]! })
  const read = readNode(file)
  const top = words[R.TREE] === 0 ? TreeNode.empty(0) : Tree.root(read, words[R.TREE]!, words[R.TREE_SUM]!, words[R.TREE_LEVEL]!)
  const index = new Index(new Tree(read, top, Math.max(1, words[R.TREE_NODES]!)))
  if (words[R.TREE] !== 0) startIndex(index, words)
  const place = logPlace(words)
  const blocks = { placed: (block: number, count: number) => space.markRun(block, count), freed: (block: number) => space.release(block) }
  const found = SegmentLog.read(file, idOf(words), place, (group) => index.apply(group, blocks), (group) => contentsLeft([group]).every((run) => contentsAt(file, run) !== undefined))
  if (found.here.group < words[R.LOG_SAVED]!) throw new Damaged(`the log ends at commit ${found.here.group}, and ${words[R.LOG_SAVED]} was saved`)
  const log = new SegmentLog(space, idOf(words), place, found)
  space.fit()
  const root = new Root(file, words, false)
  return { space, log, index, root, mapBlocks, isNew: false, repeat: (unlogged) => repeat(file, root, log, unlogged) }
}

function repeat(file: DiskFile, root: Root, log: SegmentLog, unlogged: readonly Int32Array[]): void {
  root.repeat()
  log.clearNext()
  const last = log.repeat()
  // Each on its own: what the last group has in use is untouched, even when records that are not in the log yet give it up.
  const runs = contentsLeft(unlogged).concat(last ? contentsLeft([last]) : [])
  for (const run of runs) writeAgain(file, run)
}

function writeAgain(file: DiskFile, run: Run): void {
  const bytes = contentsAt(file, run)
  if (!bytes) throw new Damaged("contents of the last commit")
  writeAll(file, bytes, run.block * PAGE)
}

/** What blocks hold, if it is what their commit wrote. */
function contentsAt(file: DiskFile, { block, sums }: Run): Uint8Array | undefined {
  const bytes = new Uint8Array(sums.length * PAGE)
  const words = new Int32Array(bytes.buffer)
  if (file.read(bytes, { at: block * PAGE }) !== bytes.length) return undefined
  return sums.every((sum, i) => checksum(words, i * PAGE_WORDS, (i + 1) * PAGE_WORDS, block + i) === sum) ? bytes : undefined
}

const readNode = (file: DiskFile): NodeReader => (block, sum) => {
  const words = new Int32Array(NODE_WORDS)
  try {
    file.read(new Uint8Array(words.buffer), { at: block * PAGE })
  } catch (error) {
    throw error instanceof HandleLost ? error : new Damaged(`names and metadata in block ${block} cannot be read: ${String(error)}`)
  }
  if (checksum(words, 0, NODE_WORDS, block) !== sum) throw new Damaged(`names and metadata in block ${block}`)
  return words
}
