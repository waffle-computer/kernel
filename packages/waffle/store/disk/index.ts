import { FileType, ROOT_INO, SOURCE_WORDS } from "../../kernel/tables/files.ts"
import { LAST_FILE, NO_CUT } from "../../kernel/tables/store.ts"
import {
  type Changes,
  eachRecord,
  Saved,
  SavedName,
  TIME_WORDS,
  TYPE_SHIFT,
} from "../log/records.ts"
import { eachPlace, Item } from "./items.ts"
import { VALUE_WORDS } from "./node.ts"
import { SEGMENT_BLOCKS } from "./space.ts"
import { Tree } from "./tree.ts"

const NO_FILE = 0
const STRETCH_BITS = 6
const STRETCH = 1 << STRETCH_BITS

/** What a change of the tree does to blocks. */
export interface BlockChanges {
  placed(block: number, count: number): void
  freed(block: number): void
}

/** The folder that a folder is in. Behind a gap this can be the only word of it. Any other file has a time there. */
export function folderOf(words: Int32Array, at: number, count: number): number {
  const isFolder = words[at + Saved.MODE]! >>> TYPE_SHIFT === FileType.DIR
  return isFolder && count > Saved.PARENT ? words[at + Saved.PARENT]! : NO_FILE
}

/**
 * Names, metadata and the places of contents, as the last commit left them. Only the disk Worker has this. So it alone
 * decides when a block is free again, and nothing a program does, or fails to finish, can touch that.
 */
export class Index implements Changes {
  private blocks: BlockChanges = { placed: () => {}, freed: () => {} }
  /** Above the number of every file that a commit had, also of those that are gone. */
  nextFile = ROOT_INO + 1
  /** The latest time at which a file or a directory changed, as in memory. Every change also changes one that is left. */
  readonly latest = new Int32Array(TIME_WORDS)
  constructor(readonly tree: Tree) {}

  /** The two of them, from an older commit than what will be applied. */
  startFrom(nextFile: number, latest: Int32Array): void {
    // A wrapped root counter says nothing about how many numbers the tree already holds.
    this.nextFile = nextFile <= ROOT_INO ? LAST_FILE + 1 : nextFile
    this.latest.set(latest)
  }

  /** The number for a file that a mount makes. */
  newFile(): number | undefined {
    if (this.nextFile > LAST_FILE) return undefined
    return this.nextFile++
  }

  /** Give files that come from now on numbers from `file` on. */
  skipTo(file: number): void {
    this.nextFile = file
  }

  /** Make the records of a commit true, in this order. */
  apply(words: Int32Array, blocks: BlockChanges): void {
    this.blocks = blocks
    eachRecord(words, this)
  }

  drop(file: number): void {
    const { tree } = this
    // Behind a gap in the log, this can be the only record of the file.
    this.nextFile = Math.max(this.nextFile, file + 1)
    // The inode goes last. Without it a search for the rest would begin in the node before this one, and the disk may not have that
    // any more. Nothing of this file is there, so that must not stop the volume.
    while (tree.seek(file, Item.INODE, 1)) {
      if (tree.kind === Item.BLOCKS) this.freeStretch(0)
      tree.remove(file, tree.kind, tree.arg)
    }
    tree.remove(file, Item.INODE, 0)
    tree.remove(NO_FILE, Item.ORPHAN, file)
  }

  unname(directory: number, cookie: number): void {
    this.tree.remove(directory, Item.NAME, cookie)
  }

  inode(file: number, cut: number, words: Int32Array, at: number, count: number): void {
    this.put(file, Item.INODE, 0, words, at, count)
    if (count <= Saved.NLINK || words[at + Saved.NLINK] === 0)
      this.tree.put(NO_FILE, Item.ORPHAN, file, 0)
    if (cut !== NO_CUT) this.cut(file, cut)
    // Its contents have arrived, or never were anywhere else.
    if (count <= Saved.AUX && words[at + Saved.MODE]! >>> TYPE_SHIFT === FileType.FILE)
      this.tree.remove(file, Item.TEXT, 0)
    this.nextFile = Math.max(this.nextFile, file + 1, folderOf(words, at, count) + 1)
    this.changedAt(words[at + Saved.CTIME]!, words[at + Saved.CTIME + 1]!)
  }
  private changedAt(low: number, high: number): void {
    const { latest } = this
    const isLater = high > latest[1]! || (high === latest[1] && low >>> 0 > latest[0]! >>> 0)
    if (isLater) latest.set([low, high])
  }

  name(directory: number, cookie: number, words: Int32Array, at: number, count: number): void {
    this.put(directory, Item.NAME, cookie, words, at, count)
  }

  text(file: number, words: Int32Array, at: number, count: number): void {
    for (let piece = 0; piece * VALUE_WORDS < count; piece++) {
      const from = piece * VALUE_WORDS
      this.put(file, Item.TEXT, piece, words, at + from, Math.min(VALUE_WORDS, count - from))
    }
  }

  placed(
    file: number,
    index: number,
    block: number,
    words: Int32Array,
    at: number,
    count: number,
  ): void {
    this.blocks.placed(block, count)
    for (let done = 0; done < count;) {
      const first = index + done
      const within = first % STRETCH
      const n = Math.min(STRETCH - within, count - done)
      this.readStretch(file, first >> STRETCH_BITS)
      for (let i = 0; i < n; i++) {
        const old = this.pairs[(within + i) * 2]!
        // The same commit may be applied twice, when reading the tree was cut short the first time.
        if (old !== 0 && old !== block + done + i) this.blocks.freed(old)
        this.pairs[(within + i) * 2] = block + done + i
        this.pairs[(within + i) * 2 + 1] = words[at + done + i]!
      }
      this.writeStretch(file, first >> STRETCH_BITS)
      done += n
    }
  }

  private put(
    file: number,
    kind: number,
    arg: number,
    words: Int32Array,
    at: number,
    count: number,
  ): void {
    const { tree } = this
    tree.put(file, kind, arg, count)
    for (let i = 0; i < count; i++) tree.words[tree.at + i] = words[at + i]!
  }

  // ---- Where contents are ----

  private readonly pairs = new Int32Array(STRETCH * 2)
  private readStretch(file: number, stretch: number): boolean {
    this.pairs.fill(0)
    if (!this.tree.find(file, Item.BLOCKS, stretch)) return false
    this.decode()
    return true
  }
  /** Take the item that the tree stands at. */
  private decode(): void {
    const { words, at, length } = this.tree
    const { pairs } = this
    if (words[at]! >= 0) {
      for (let i = 0; i < length; i++) pairs[i] = words[at + i]!
      return
    }
    for (let i = 0; i < length - 1; i++) {
      pairs[i * 2] = i - words[at]!
      pairs[i * 2 + 1] = words[at + 1 + i]!
    }
  }

  private writeStretch(file: number, stretch: number): void {
    const { pairs, tree } = this
    let count = STRETCH
    while (count > 0 && pairs[count * 2 - 2] === 0) count--
    if (count === 0) {
      tree.remove(file, Item.BLOCKS, stretch)
      return
    }
    let inRow = 1
    while (inRow < count && pairs[0] !== 0 && pairs[inRow * 2] === pairs[0]! + inRow) inRow++
    if (inRow < count || pairs[0] === 0) {
      tree.put(file, Item.BLOCKS, stretch, count * 2)
      for (let i = 0; i < count * 2; i++) tree.words[tree.at + i] = pairs[i]!
      return
    }
    tree.put(file, Item.BLOCKS, stretch, count + 1)
    tree.words[tree.at] = -pairs[0]!
    for (let i = 0; i < count; i++) tree.words[tree.at + 1 + i] = pairs[i * 2 + 1]!
  }

  /** Free the blocks from page `from` on of the stretch that the tree stands at. It is in `pairs` afterwards, without them. */
  private freeStretch(from: number): void {
    this.pairs.fill(0)
    this.decode()
    for (let i = from * 2; i < STRETCH * 2; i += 2)
      if (this.pairs[i] !== 0) this.blocks.freed(this.pairs[i]!)
    this.pairs.fill(0, from * 2)
  }

  private cut(file: number, keep: number): void {
    const { tree } = this
    let stretch = keep >> STRETCH_BITS
    if (keep % STRETCH !== 0 && tree.find(file, Item.BLOCKS, stretch)) {
      this.freeStretch(keep % STRETCH)
      this.writeStretch(file, stretch)
    }
    if (keep % STRETCH !== 0) stretch++
    while (tree.seek(file, Item.BLOCKS, stretch) && tree.kind === Item.BLOCKS) {
      this.freeStretch(0)
      tree.remove(file, Item.BLOCKS, tree.arg)
    }
  }

  /** The checksums of `count` pages of a file that are all on disk. */
  sums(file: number, first: number, count: number, out: Int32Array): void {
    for (let done = 0; done < count;) {
      const within = (first + done) % STRETCH
      this.readStretch(file, (first + done) >> STRETCH_BITS)
      const n = Math.min(STRETCH - within, count - done)
      for (let i = 0; i < n; i++) out[done + i] = this.pairs[(within + i) * 2 + 1]!
      done += n
    }
  }

  /** Where the pages of a file from `first` on are, or 0 for one that has no block. */
  places(file: number, first: number, out: Int32Array): void {
    for (let done = 0; done < out.length;) {
      const within = (first + done) % STRETCH
      this.readStretch(file, (first + done) >> STRETCH_BITS)
      const n = Math.min(STRETCH - within, out.length - done)
      for (let i = 0; i < n; i++) out[done + i] = -this.pairs[(within + i) * 2]!
      done += n
    }
  }
  /** Tell for each item with blocks of a file which pages it can have. */
  stretches(file: number, use: (first: number, last: number) => void): void {
    this.tree.scanFile(file, Item.BLOCKS, 0, (_, kind, arg) => {
      if (kind !== Item.BLOCKS) return false
      use(firstPageOf(arg), firstPageOf(arg) + STRETCH - 1)
      return true
    })
  }

  /** Where a page of a file is, or 0. */
  blockOf(file: number, index: number): number {
    this.readStretch(file, index >> STRETCH_BITS)
    return this.pairs[(index % STRETCH) * 2]!
  }

  /** Every page that has a block, by file and page. */
  eachBlock(use: (file: number, index: number, block: number, sum: number) => void): void {
    this.tree.scan(0, 0, 0, (file, kind, arg, words, at, length) => {
      if (kind === Item.BLOCKS)
        eachPlace(words, at, length, (i, block, sum) => use(file, arg * STRETCH + i, block, sum))
      return true
    })
  }

  /** For the checks: every rule between items that does not hold. */
  problems(): string[] {
    const bad: string[] = []
    const inodes = new Map<number, Int32Array>()
    const names = new Map<number, number>()
    const wanted = new Map<number, string[]>()
    const texts = new Map<number, number>()
    this.tree.scan(NO_FILE, 0, 0, (file, kind, arg, words, at, length) => {
      if (file === NO_FILE) return true
      if (kind === Item.TEXT) texts.set(file, (texts.get(file) ?? 0) + length)
      if (kind === Item.INODE) inodes.set(file, words.slice(at, at + length))
      else if (!inodes.has(file)) bad.push(`item ${kind} ${arg} of ${file}, which has no inode`)
      if (kind !== Item.NAME) return true
      names.set(file, (names.get(file) ?? 0) + 1)
      const child = words[at + SavedName.CHILD]!
      wanted.set(child, (wanted.get(child) ?? []).concat(`name ${arg} in ${file}`))
      return true
    })
    for (const [child, what] of wanted)
      if (!inodes.has(child)) bad.push(`${what.join(", ")} leads to ${child}, which has no inode`)
    const orphans = new Set(this.orphans())
    for (const [file, inode] of inodes) {
      if (((inode[Saved.NLINK] ?? 0) === 0) !== orphans.has(file))
        bad.push(`file ${file} is ${orphans.has(file) ? "" : "not "}listed as one without a name`)
      const type = inode[Saved.MODE]! >>> TYPE_SHIFT
      const [nlink, led] = [inode[Saved.NLINK] ?? 0, wanted.get(file)?.length ?? 0]
      const isReached =
        type === FileType.DIR ? file === ROOT_INO || nlink === 0 || led === 1 : nlink === led
      if (!isReached) bad.push(`${led} names lead to file ${file}, which counts ${nlink}`)
      const source = (inode[Saved.AUX] ?? 0) === 0 ? 0 : SOURCE_WORDS
      if (type === FileType.FILE && (texts.get(file) ?? 0) !== source)
        bad.push(`file ${file} has ${texts.get(file) ?? 0} words of text, wants ${source}`)
      const count = type === FileType.DIR ? inode[Saved.COUNT] : 0
      if ((count ?? 0) !== (names.get(file) ?? 0))
        bad.push(`directory ${file} counts ${count}, has ${names.get(file)}`)
      if (file >= this.nextFile) bad.push(`file ${file}, the next one is ${this.nextFile}`)
    }
    return bad
  }

  /** Files without a name: those that were open when this was saved, and folders that are being emptied. After a mount all of them can go. */
  orphans(): number[] {
    const found: number[] = []
    this.tree.scanFile(NO_FILE, Item.ORPHAN, 0, (_, kind, arg) => {
      if (kind !== Item.ORPHAN) return false
      found.push(arg)
      return true
    })
    return found
  }
}

/** All words of an inode, or `undefined` when there is no such file. */
export function readInode(tree: Tree, file: number): Int32Array | undefined {
  if (!tree.find(file, Item.INODE, 0)) return undefined
  const inode = new Int32Array(Saved.WORDS)
  inode.set(tree.words.subarray(tree.at, tree.at + tree.length))
  return inode
}

export const firstPageOf = (stretch: number): number => stretch * STRETCH

/** One of these records changes this file, or a name in this folder. */
export function isAbout(file: number, groups: readonly Int32Array[]): boolean {
  let isFound = false
  const look = (changed: number): void => {
    isFound ||= changed === file
  }
  const all = { drop: look, unname: look, inode: look, name: look, text: look, placed: look }
  for (const words of groups) eachRecord(words, all)
  return isFound
}

/** Contents in blocks that follow each other, with the checksum of each. */
export interface Run {
  readonly block: number
  readonly sums: readonly number[]
}
/**
 * The contents that records leave in use, when all of them are applied in their order. A commit that the disk refused
 * goes into the next group with later changes, so a group can name a block and give it up itself: the file is gone, or
 * shorter, or has the page elsewhere. Such a block is free as soon as the group is saved, and holds anything after that.
 *
 * They come in the order of the disk. A save puts pages in a row as programs have changed them, which is often not the order of the pages
 * in their file. A list by file has a run for each block then, and each run is a write for whoever writes all of it again. None is longer
 * than the longest write of a save: a page that is about to be stopped waits for one.
 */
export function contentsLeft(groups: readonly Int32Array[]): Run[] {
  const index = new Index(Tree.inMemory())
  const nobody = { placed: () => {}, freed: () => {} }
  for (const words of groups) index.apply(words, nobody)
  const blocks: { readonly block: number; readonly sum: number }[] = []
  index.eachBlock((_file, _index, block, sum) => void blocks.push({ block, sum }))
  const runs: { block: number; sums: number[] }[] = []
  for (const { block, sum } of blocks.toSorted((a, b) => a.block - b.block)) {
    const last = runs.at(-1)
    const follows =
      last !== undefined &&
      last.block + last.sums.length === block &&
      last.sums.length < SEGMENT_BLOCKS
    if (follows) last.sums.push(sum)
    else runs.push({ block, sums: [sum] })
  }
  return runs
}
