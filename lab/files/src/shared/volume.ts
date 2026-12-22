import { FileType, ROOT_INO } from "../store.ts"
import { SharedDisk, slotOf } from "./disk.ts"
import type { DiskFile } from "./disk-file.ts"
import { DIRECT_PAGES, Head, InodeField as I, type Layout, NO_CUT, PAGE, PAGE_WORDS, PageField as P } from "./layout.ts"
import { checksum } from "./log-file.ts"
import { Places } from "./places.ts"
import { everyFresh, type Replay, replay, type SavedName } from "./records.ts"
import { newMark, readRoots, SegmentLog, writeRoot } from "./segment-log.ts"
import { SharedStore } from "./shared-store.ts"
import { SEGMENT, Space } from "./space.ts"

/**
 * The disk Worker's part of opening a volume, which is one file: fill `memory` from it, or make it new. Reads the
 * whole log and none of the contents, except those that came with the last commit.
 */
export function openVolume(memory: SharedArrayBuffer, at: Layout, owner: number, file: DiskFile): SharedDisk {
  SharedStore.format(memory, at, false)
  const w = new Int32Array(memory, at.base * 4)
  const space = new Space(file)
  const places = new Places(at.inodes)
  const [root] = readRoots(file)
  if (root) {
    const saved: Replay = { w, at, places, names: new Map(), texts: new Map() }
    const log = SegmentLog.open(file, space, root.start, root.mark, (words) => replay(saved, words), (words) => everyFresh(words, (block, count, sums) => arrived(file, block, count, sums)))
    if (log) {
      restore(saved, space, memory, owner)
      w[Head.DURABLE] = 1
      const disk = new SharedDisk(memory, at, owner, space, places, log, root.generation)
      disk.base = root.base
      space.reserve = 2 + Math.ceil(log.length / SEGMENT)
      w[Head.FULL] = space.ensure(at.pages)
      return disk
    }
    // Only the first log can be without a commit: every later one was flushed before anything named it.
    if (root.generation !== 1) throw new Error("this volume's log is damaged")
  }
  w[Head.DURABLE] = 1
  const log = new SegmentLog(space, newMark(), [space.takeSegment()])
  w[Head.FULL] = space.ensure(at.pages)
  writeRoot(file, { generation: 1, start: log.start, mark: log.mark, base: 0 })
  return new SharedDisk(memory, at, owner, space, places, log, 1)
}

/** Whether blocks hold what their commit wrote. */
function arrived(file: DiskFile, block: number, count: number, sums: Int32Array): boolean {
  const bytes = new Uint8Array(count * PAGE)
  const words = new Int32Array(bytes.buffer)
  if (file.read(bytes, { at: block * PAGE }) !== bytes.length) return false
  return sums.every((sum, i) => checksum(words, i * PAGE_WORDS, (i + 1) * PAGE_WORDS, block + i) === sum)
}

function restore({ w, at, places, names, texts }: Replay, space: Space, memory: SharedArrayBuffer, owner: number): void {
  const f = new Float64Array(memory, at.base * 4)
  let high = ROOT_INO + 1
  for (let ino = ROOT_INO; ino < at.inodes; ino++) if (w[at.inode + ino * I.WORDS + I.MODE] !== 0) high = ino + 1
  w[Head.INODE_HIGH] = high
  for (let ino = high - 1; ino >= ROOT_INO; ino--) {
    const r = at.inode + ino * I.WORDS
    if (w[r + I.MODE] === 0) {
      w[r + I.DIRTY] = w[Head.INODE_FREE]!
      w[Head.INODE_FREE] = ino
      continue
    }
    // The version is never below the birth.
    f[Head.NUMBER >> 1] = Math.max(f[Head.NUMBER >> 1]!, f[(r + I.VERSION) >> 1]!)
    w[r + I.CUT] = NO_CUT
    w[r + I.SAVED] = 1
    // Files stay on disk until somebody reads them. Only links, and the maps of large files, are brought in.
    places.each(ino, (index, block) => {
      space.mark(block, 1)
      w[slotFor(w, at, r, ino, index)] = -block
    })
    if (w[r + I.MODE]! >>> 16 === FileType.LINK) restoreText(w, at, memory, r, ino, texts.get(ino)!)
  }
  restoreNames(names, new SharedStore(memory, at, owner), w, at)
}

function restoreText(w: Int32Array, at: Layout, memory: SharedArrayBuffer, r: number, ino: number, text: Uint8Array): void {
  const page = freshPage(w, at, ino, 0)
  w[r + I.DIRECT] = page
  new Uint8Array(memory, at.base * 4).set(text, (at.page + page * PAGE_WORDS) * 4)
}

function restoreNames(names: Replay["names"], store: SharedStore, w: Int32Array, at: Layout): void {
  for (const [parent, entries] of names) {
    const { [I.COOKIE]: cookie } = w.subarray(at.inode + parent * I.WORDS, at.inode + (parent + 1) * I.WORDS)
    for (const [position, { child, name }] of inOrder(entries)) store.restoreEntry(parent, child, name, position)
    w[at.inode + parent * I.WORDS + I.COOKIE] = cookie!
  }
}
/** Mostly they are already: a commit lists new names newest first, a new log by slot. */
function inOrder(entries: ReadonlyMap<number, SavedName>): [number, SavedName][] {
  return Array.from(entries).sort(([a], [b]) => a - b)
}

function freshPage(w: Int32Array, at: Layout, ino: number, index: number): number {
  const page = w[Head.PAGE_HIGH]!
  if (page >= at.pages) throw new Error("the page maps of this volume are larger than the page cache")
  w[Head.PAGE_HIGH] = page + 1
  w[Head.PAGES_LEFT]!--
  w[at.pageTable + page * P.WORDS + P.INODE] = ino
  w[at.pageTable + page * P.WORDS + P.INDEX] = index
  return page
}

/** The word that names page `index`, with the map pages on the way made. */
function slotFor(w: Int32Array, at: Layout, r: number, ino: number, index: number): number {
  const makeMap = (pointer: number): void => {
    if (w[pointer] === 0) w[pointer] = freshPage(w, at, ino, -1)
  }
  const rest = index - DIRECT_PAGES
  if (rest >= 0 && rest < PAGE_WORDS) makeMap(r + I.INDIRECT)
  if (rest >= PAGE_WORDS) {
    makeMap(r + I.DOUBLE)
    makeMap(at.page + w[r + I.DOUBLE]! * PAGE_WORDS + Math.floor((rest - PAGE_WORDS) / PAGE_WORDS))
  }
  return slotOf(w, at, r, index)
}
