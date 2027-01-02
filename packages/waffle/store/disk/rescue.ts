import { FileType, ROOT_INO } from "../../kernel/tables/files.ts"
import { checksum } from "../log/checksum.ts"
import { Durable, LAST_FILE, type Layout, PAGE } from "../../kernel/tables/store.ts"
import { failForGood } from "./answers.ts"
import { formatFiles } from "../../kernel/core.ts"
import { Saved, SavedName, TYPE_SHIFT, Words } from "../log/records.ts"
import { Damaged } from "./damage.ts"
import { SharedDisk } from "./disk.ts"
import type { DiskFile } from "./disk-file.ts"
import type { MakeHelpers } from "./helpers.ts"
import { Held } from "./held.ts"
import { firstPageOf, Index } from "./index.ts"
import { eachPlace, Item } from "./items.ts"
import { N, NODE_WORDS, TreeNode } from "./node.ts"
import { Clear, Kept } from "./loss.ts"
import { findRoots, R, readRoot, Root } from "./root.ts"
import { type Group, type LogPlace, SegmentLog } from "./segment-log.ts"
import { Space } from "./space.ts"
import { Tree } from "./tree.ts"
import { idOf, logPlace, open, showRoot, startIndex, toldBy } from "./volume.ts"
import { nsAt } from "../time.ts"

/** What a rescued volume does not have any more. */
export interface Missing {
  /** Nodes of the tree that cannot be read. Each held some 30 files, or more names. */
  nodes: number
  /** The log has a gap. All commits after that place are missing. */
  isLogCut: boolean
  /** Names whose file is missing, and files whose directory is. Those are in `lost+found` under their numbers. */
  namesWithoutFile: number
  filesWithoutName: number
}
type Key = readonly [file: number, kind: number, arg: number]
/** Items from the first key on, and before the second one, are lost. */
interface Hole {
  readonly from: Key
  readonly to: Key
}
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
export function rescueVolume(
  memory: SharedArrayBuffer,
  at: Layout,
  file: DiskFile,
  make: MakeHelpers,
): Rescued {
  const fixed = fixedFile(file)
  const words = readRoot(fixed)
  if (!words) throw new Damaged("there is nothing in it")
  const missing: Missing = { nodes: 0, isLogCut: false, namesWithoutFile: 0, filesWithoutName: 0 }
  // Into a new tree in memory, which can take changes wherever the one on disk has holes.
  const index = new Index(Tree.inMemory())
  const holes: Hole[] = []
  if (words[R.TREE] !== 0) startIndex(index, words)
  if (words[R.TREE] !== 0)
    copyNode(
      fixed,
      index.tree,
      [words[R.TREE]!, words[R.TREE_SUM]!],
      { from: START, to: END },
      holes,
    )
  const firstNew = index.nextFile
  missing.nodes = holes.length
  const told = toldBy(words)
  const { hasGap } = SegmentLog.read(
    fixed,
    idOf(words),
    logPlace(words),
    told,
    (group) => index.apply(group, NOBODY),
    () => true,
  )
  missing.isLogCut = hasGap
  markLost(index.tree, holes, firstNew)
  return show(memory, at, fixed, words, index, missing, make)
}

/**
 * Open the commits after a gap, which the mount left out. Only what they say themselves is there, so nothing in it is a
 * mixture with an older state: a page that none of them wrote answers with an error, and a file or a directory whose
 * name none of them has is in `lost+found`. Undefined when there are none. Nothing is written.
 */
export function rescueLater(
  memory: SharedArrayBuffer,
  at: Layout,
  file: DiskFile,
  make: MakeHelpers,
): Rescued | undefined {
  const fixed = fixedFile(file)
  const roots = findRoots(fixed)
  const groups = roots.whole.length > 0 ? (open(fixed, roots).loss?.later.groups ?? []) : []
  if (groups.length === 0) return undefined
  const index = new Index(Tree.inMemory())
  for (const [i, { number, words }] of groups.entries()) {
    if (i > 0 && number !== groups[i - 1]!.number + 1) forgetChanged(index, groups.slice(i))
    index.apply(words, NOBODY)
  }
  markLost(index.tree, [{ from: START, to: END }], Infinity)
  return show(
    memory,
    at,
    fixed,
    roots.whole[0]!,
    index,
    {
      nodes: 0,
      isLogCut: true,
      namesWithoutFile: 0,
      filesWithoutName: 0,
    },
    make,
  )
}

/**
 * One more commit is missing before these. It may have changed the same files, so what is known of them from before that
 * would not fit. Names stay, and files that these do not touch are whole as they were.
 */
function forgetChanged(index: Index, groups: readonly Group[]): void {
  const changed = new Index(Tree.inMemory())
  for (const { words } of groups) changed.apply(words, NOBODY)
  const files = new Set<number>()
  changed.tree.scan(ROOT_INO, Item.INODE, 0, (file, kind) => {
    if (kind !== Item.NAME) files.add(file)
    return true
  })
  for (const file of files) if (!index.tree.seek(file, Item.NAME, 0)) index.drop(file)
}

export interface Rescued {
  readonly disk: SharedDisk
  readonly missing: Missing
}
const NOBODY = { placed: () => {}, freed: () => {} }
const fixedFile = (file: DiskFile): DiskFile => ({
  read: (into, options) => file.read(into, options),
  getSize: () => file.getSize(),
  close: () => file.close(),
  write: readOnly,
  truncate: readOnly,
  flush: readOnly,
})

/** Mount what was found, so that programs can read it and change nothing. */
function show(
  memory: SharedArrayBuffer,
  at: Layout,
  file: DiskFile,
  root: Int32Array,
  index: Index,
  missing: Missing,
  make: MakeHelpers,
): Rescued {
  mend(index, missing)
  formatFiles(memory, at, Durable.DISK)
  const w = new Int32Array(memory, at.base * Int32Array.BYTES_PER_ELEMENT)
  showRoot(index, w, at, new Words())
  const space = new Space(file)
  const place: LogPlace = { segment: 1, at: 0, group: 0, sum: 0 }
  const disk = new SharedDisk(
    memory,
    at,
    {
      space,
      index,
      log: new SegmentLog(space, idOf(root), place),
      root: new Root(file, root, root),
      mapBlocks: [],
      leftovers: new Int32Array(0),
      nameless: [],
      folders: [],
      isNew: false,
      latest: nsAt(index.latest, 0),
      loss: undefined,
      doubt: undefined,
      beforeLast: index.latest,
      kept: new Kept(space, undefined, []),
      held: new Held(space),
      hasGap: false,
      clear: Clear.ON_REPEAT,
      highest: 0,
      repeat: readOnly,
    },
    0,
    make,
  )
  failForGood(w)
  return { disk, missing }
}

/** Put all items of a node and those below it in `to`. `range` is where its keys lie. */
function copyNode(
  file: DiskFile,
  to: Tree,
  [block, sum]: readonly [number, number],
  range: Hole,
  holes: Hole[],
): void {
  const words = new Int32Array(NODE_WORDS)
  file.read(new Uint8Array(words.buffer), { at: block * PAGE })
  const node = checksum(words, 0, NODE_WORDS, block) === sum ? TreeNode.of(words) : undefined
  if (!node) {
    holes.push(range)
    return
  }
  const keyAt = (i: number): Key =>
    i < node.count ? [node.fileAt(i), node.kindAt(i), node.argAt(i)] : range.to
  for (let i = 0; i < node.count; i++) {
    const from = node.valueAt(i)
    if (words[N.LEVEL]! > 0) {
      copyNode(
        file,
        to,
        [words[from]!, words[from + 1]!],
        { from: keyAt(i), to: keyAt(i + 1) },
        holes,
      )
      continue
    }
    to.put(node.fileAt(i), node.kindAt(i), node.argAt(i), node.lengthAt(i))
    to.words.set(words.subarray(from, from + node.lengthAt(i)), to.at)
  }
}

/**
 * A file can still have its inode while the places of its contents were in a hole: its items lie on both sides of the
 * edge, or the log has the inode because of a later change. What the log does not bring either would read as zeros, so
 * reading it becomes an error. That is also so for pages that were never written, because nobody can tell them apart. A
 * link without its text goes away, and so does a file whose contents are elsewhere when nothing says what they are.
 * Files from number `firstNew` on are newer than the tree, and never had anything there.
 */
function markLost(tree: Tree, holes: readonly Hole[], firstNew: number): void {
  const isLost = (key: Key): boolean =>
    holes.some(({ from, to }) => !isBelow(key, from) && isBelow(key, to))
  for (const { file, type, pages, hasText } of filesBelow(tree, firstNew)) {
    if (hasText && !tree.find(file, Item.TEXT, 0)) {
      tree.remove(file, Item.INODE, 0)
      continue
    }
    // Where its contents have not arrived, nobody looks at its pages.
    if (type !== FileType.FILE || hasText) continue
    for (let stretch = 0; firstPageOf(stretch) < pages; stretch++) {
      if (isLost([file, Item.BLOCKS, stretch]))
        markPlaces(tree, file, stretch, Math.min(firstPageOf(1), pages - firstPageOf(stretch)))
    }
  }
}
interface Known {
  readonly file: number
  readonly type: number
  readonly pages: number
  readonly hasText: boolean
}
function filesBelow(tree: Tree, firstNew: number): Known[] {
  const files: Known[] = []
  tree.scan(ROOT_INO, Item.INODE, 0, (file, kind, _arg, words, at, length) => {
    if (kind !== Item.INODE || file >= firstNew) return true
    const inode = new Int32Array(Saved.WORDS)
    inode.set(words.subarray(at, at + length))
    const size = inode[Saved.SIZE_HIGH]! * 2 ** 32 + (inode[Saved.SIZE]! >>> 0)
    const type = inode[Saved.MODE]! >>> TYPE_SHIFT
    files.push({
      file,
      type,
      pages: Math.ceil(size / PAGE),
      hasText: type === FileType.LINK || (type === FileType.FILE && inode[Saved.AUX] !== 0),
    })
    return true
  })
  return files
}
/** Every one of the first `count` pages of a stretch that has no place gets one that cannot be read. */
function markPlaces(tree: Tree, file: number, stretch: number, count: number): void {
  const places = new Int32Array(count * 2)
  for (let i = 0; i < count; i++) places[i * 2] = UNREADABLE
  const use = (i: number, block: number, sum: number): void => {
    if (i < count) places.set([block, sum], i * 2)
  }
  if (tree.find(file, Item.BLOCKS, stretch)) eachPlace(tree.words, tree.at, tree.length, use)
  tree.put(file, Item.BLOCKS, stretch, places.length)
  tree.words.set(places, tree.at)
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
    if (kind === Item.NAME)
      names.push({
        directory: file,
        cookie: arg,
        child: words[at + SavedName.CHILD]!,
        isDirectory: words[at + SavedName.LENGTH]! >>> TYPE_SHIFT === FileType.DIR,
      })
    return true
  })
  for (const file of new Set([ROOT_INO].concat(names.map((name) => name.directory))))
    if (!inodes.has(file)) inodes.set(file, emptyDirectory())
  const named = new Map<number, number>()
  const count = (file: number, word: number): void => void inodes.get(file)![word]!++
  const isDirectory = (file: number): boolean =>
    inodes.get(file)![Saved.MODE]! >>> TYPE_SHIFT === FileType.DIR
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
    // One without a name was being emptied. It has none for its folders either.
    if (inodes.get(directory)![Saved.NLINK] !== 0) count(directory, Saved.NLINK)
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
  // If no root record is left that told of an earlier gap, the commits behind both are found here. The inode can then be from an
  // older state than some of the names, and a new one may not take their place.
  for (const { directory, cookie } of names) {
    const inode = inodes.get(directory)!
    inode[Saved.COOKIE] = Math.max(inode[Saved.COOKIE]!, cookie)
  }
  const homeless = Array.from(inodes.keys()).filter((file) => file !== ROOT_INO && !named.has(file))
  missing.filesWithoutName = homeless.length
  if (homeless.length > 0) {
    const shelter = index.newFile() ?? unusedNumber(inodes)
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

/** A rescue is read-only. Only its own view needs a free number for lost+found. */
function unusedNumber(inodes: ReadonlyMap<number, Int32Array>): number {
  for (let file = ROOT_INO + 1; file <= LAST_FILE; file++) if (!inodes.has(file)) return file
  throw new Damaged("no file number for lost+found")
}

function emptyDirectory(): Int32Array {
  const inode = new Int32Array(Saved.WORDS)
  inode[Saved.MODE] = DIRECTORY_MODE
  inode[Saved.NLINK] = 2
  // Later names of a directory that lost its inode may have any cookie.
  inode[Saved.COOKIE] = 1 << 30
  return inode
}

function putName(
  tree: Tree,
  directory: number,
  cookie: number,
  child: number,
  type: number,
  name: string,
): void {
  const bytes = new Uint8Array(Math.ceil(name.length / 4) * 4)
  new TextEncoder().encodeInto(name, bytes)
  const words = new Int32Array(bytes.buffer)
  tree.put(directory, Item.NAME, cookie, SavedName.NAME + words.length)
  const head = [child, (type << TYPE_SHIFT) | name.length]
  tree.words.set(head, tree.at + SavedName.CHILD)
  tree.words.set(words, tree.at + SavedName.NAME)
}
