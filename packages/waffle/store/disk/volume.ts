import {
  Durable,
  ROOT_INO,
  checksum,
  FIRST_VOLUME,
  Head,
  type Layout,
  MEMORY_SHARE,
  MountField,
  NO_CUT,
  PAGE,
  PAGE_WORDS,
  mountRow,
  NameCache,
  putInode,
  TIME_WORDS,
  Words,
  SharedStore,
  SYSTEM_PAGES,
} from "../../kernel/core.ts"
import { BlockSet } from "./block-set.ts"
import { Damaged, VolumeError } from "./damage.ts"
import { SharedDisk, type Volume } from "./disk.ts"
import {
  type DiskFile,
  HandleLost,
  isMissing,
  pause,
  readAt,
  SiteCleared,
  Unreadable,
} from "./disk-file.ts"
import { LOSSES_MOST, type OpenFile } from "./disk-loop.ts"
import { type Emptied, giveAway } from "./emptied.ts"
import { Held } from "./held.ts"
import { contentsLeft, Index, type Run } from "./index.ts"
import { Item } from "./items.ts"
import { Kept, type Loss, lossIn, lostAll, writeLoss } from "./loss.ts"
import { TreeNode } from "./node.ts"
import { nodeReader } from "./node-reader.ts"
import { findRoots, firstRoot, hasRemains, leadsToSame, R, Root, type Roots } from "./root.ts"
import {
  type Group,
  hasNewLog,
  type LogId,
  type LogPlace,
  NUMBERS_LEFT_OUT,
  type Reader,
  SegmentLog,
  type Told,
} from "./segment-log.ts"
import { Misfit, SEGMENT_BLOCKS, Space, writeAll } from "./space.ts"
import { type MapPlace, readMap } from "./space-map.ts"
import { Tree } from "./tree.ts"
import { nsAt } from "../time.ts"

/** A device can hesitate and give a block a moment later. So a start looks so often before it goes on without one, or not at all. */
const LOOKS_MOST = 3
const LOOK_AGAIN_MS = 100
/** The largest number that a word of the tables can have. A larger budget says only that there shall be no limit. */
const MOST_PAGES = 0x7fffffff

/** Pages of volumes in memory that the cache always has room for. */
const inCache = (at: Layout): number => Math.floor(at.pages * MEMORY_SHARE)

/**
 * The disk Worker's part of opening a volume, which is one file: get `memory` ready for it, or make it new. Reads the log
 * and what that changes in the tree, and of the contents only those that came with the last commit. Names come when a
 * program needs them. May make the file longer, but writes nothing. When saved commits are missing it goes back to the
 * last one before them, and `loss` tells. Throws a `VolumeError` for a file that is something else, or of a version it
 * does not know, or in which no root record leads to a tree, and `Unreadable` when that may only be because the device
 * failed. All volumes in memory may have `memoryPages` pages together. It keeps those that the cache has no room for, and
 * there the system's own count too. `emptied` is a folder that begins without what was in it.
 */
export function openVolume(
  memory: SharedArrayBuffer,
  at: Layout,
  owner: number,
  file: DiskFile,
  memoryPages = inCache(at),
  emptied?: Emptied,
): SharedDisk {
  SharedStore.format(memory, at, false)
  const base = at.base * Int32Array.BYTES_PER_ELEMENT
  const w = new Int32Array(memory, base)
  const roots = findRoots(file)
  const found = roots.whole.length > 0 ? open(file, roots) : create(file)
  const latest = nsAt(found.index.latest, 0)
  const given = emptied ? giveAway(found.index, emptied) : new Int32Array(0)
  const leftovers = new Words()
  leftovers.push(...given)
  NameCache.mount(found.index, memory, at)
  if (!found.index.tree.find(ROOT_INO, Item.INODE, 0))
    putInode(leftovers, w, new Float64Array(memory, base), at, ROOT_INO, NO_CUT)
  w[Head.DURABLE] = Durable.DISK
  const limit = mountRow(FIRST_VOLUME) + MountField.LIMIT
  w[limit] = Math.min(memoryPages, MOST_PAGES)
  const places = Math.max(0, memoryPages + SYSTEM_PAGES - inCache(at))
  const nameless = found.index.orphans()
  const volume = { ...found, latest, leftovers: leftovers.taken(), nameless }
  return new SharedDisk(memory, at, owner, volume, places)
}

/**
 * The same for a page without storage, whose files are in `file` as long as this Worker lives. `memory` has a new file system
 * already, and programs may have used it for some time: whatever they made counts as changed. All files together may have
 * `places` blocks. The system's own in other volumes have theirs beside that.
 */
export function openInMemory(
  memory: SharedArrayBuffer,
  at: Layout,
  owner: number,
  file: DiskFile,
  places: number,
): SharedDisk {
  const space = new Space(file, places)
  const found = { ...create(file, space), held: new Held(space, 0) }
  const volume = { ...found, latest: 0n, leftovers: new Int32Array(0), nameless: [] }
  return new SharedDisk(memory, at, owner, volume, places + SYSTEM_PAGES)
}

/**
 * The same for a file that the browser can end meanwhile. Nobody uses `memory` before a volume is open, so all of it is done
 * again from the start. `check` can still refuse the volume.
 */
export async function openWithRetries(
  memory: SharedArrayBuffer,
  at: Layout,
  owner: number,
  file: OpenFile,
  memoryPages?: number,
  check: (disk: SharedDisk) => void = () => {},
  emptied?: Emptied,
): Promise<SharedDisk> {
  let [looks, losses] = [0, 0]
  for (;;) {
    let isLost = false
    try {
      const disk = openVolume(memory, at, owner, file, memoryPages, emptied)
      check(disk)
      if (!disk.volume.doubt || ++looks === LOOKS_MOST) return disk
    } catch (error) {
      isLost = error instanceof HandleLost
      if (!isLost && !(error instanceof Unreadable)) throw error
      if (isLost ? ++losses > LOSSES_MOST : ++looks === LOOKS_MOST) throw error
    }
    if (!isLost) await pause(LOOK_AGAIN_MS)
    else if (!(await file.reopen())) throw new SiteCleared()
  }
}

interface Found extends Omit<Volume, "latest" | "leftovers" | "nameless"> {
  /** See `Reader`. */
  readonly isOnlyHurt?: boolean
}
/** Where a mount begins to read the log. */
export const logPlace = (root: Int32Array): LogPlace => ({
  segment: Math.floor(root[R.LOG_BLOCK]! / SEGMENT_BLOCKS),
  at: (root[R.LOG_BLOCK]! % SEGMENT_BLOCKS) * PAGE,
  group: root[R.LOG_GROUP]!,
  sum: root[R.LOG_SUM]!,
})
export const toldBy = (root: Int32Array): Told => ({
  saved: root[R.LOG_SAVED]!,
  after: root[R.LOST_AFTER]!,
  seen: root[R.LOST_SEEN]!,
})
/** The tree that a root record names does not say itself which numbers files had that are gone. */
export const startIndex = (index: Index, root: Int32Array): void =>
  index.startFrom(root[R.NEXT_FILE]!, root.subarray(R.LATEST, R.LATEST + TIME_WORDS))
export const idOf = (root: Int32Array): LogId => [root[R.VOLUME]!, root[R.VOLUME + 1]!]
const mapOf = (root: Int32Array): MapPlace => ({ block: root[R.MAP]!, sum: root[R.MAP_SUM]! })

function create(file: DiskFile, space = new Space(file)): Found {
  const segment = space.takeSegment()
  space.freeSegment(segment)
  const words = firstRoot(segment * SEGMENT_BLOCKS)
  const place = { segment, at: 0, group: 0, sum: 0 }
  const log = new SegmentLog(space, idOf(words), place)
  const loss = hasRemains(file) ? lostAll(place) : undefined
  writeLoss(words, loss)
  const tree = new Tree(nodeReader(file), TreeNode.empty(0), 1)
  const root = new Root(file, words)
  const kept = new Kept(space, undefined, [])
  return {
    space,
    log,
    index: new Index(tree),
    root,
    mapBlocks: [],
    isNew: true,
    loss,
    doubt: undefined,
    highest: 0,
    hasGap: false,
    kept,
    held: new Held(space),
    repeat: (...how) => repeat(file, root, log, ...how),
  }
}

/**
 * Both records can lead to different trees: a new tree is written, and flushed, before the first record names it, and only
 * some commits later the second one does. So the older record leads to the same state, and what it needs has been on the
 * disk for longer. The newer one is tried only when that way has a gap, can't be read, or lacks a node. See `better`.
 *
 * Blocks of the older tree can be in use again while the flushes with the second record may still be missing. That is safe
 * only because a mount notices it. It applies the whole log since that tree, and that changes nearly every node that the newer
 * tree has replaced. So those are read here, and one that was written over is a gap. For the others see `hasWhatIsFree`. Whoever
 * puts any of that off, or leaves nodes out, loses files without noticing.
 *
 * What the device cannot read may be whole, and readable the next time. So as long as there is such a thing, this goes on
 * only with a record that has every commit the other one can have. It neither leaves out commits nor calls the volume damaged.
 *
 * When a commit is missing, perhaps only the newest record or a later commit tells of that. If the device cannot read a place
 * that could be the one, nobody knows, and then `doubt` tells.
 */
export function open(file: DiskFile, { whole: [newest, older], unread }: Roots): Found {
  if (!older || leadsToSame(newest!, older)) {
    const only = attempt(() => mount(file, newest!, newest!, older))
    return unread ? inDoubt(file, only, unread) : orThrow(only)
  }
  const before = attempt(() => mount(file, older, newest!, older))
  const hasAll = isFound(before) && hasWhatIsFree(file, before, newest!)
  if (isComplete(before) && hasAll) return before
  // Nothing else is left to go back to. So where this tree is not whole, only what needs that place fails.
  if (before instanceof VolumeError) return mount(file, newest!, newest!)
  const now = attempt(() => mount(file, newest!, newest!))
  if (isFound(before)) return better(before, now, newest!, hasAll)
  // The older tree may have what is damaged in this one. It never leads to more commits.
  if (!isFound(now) || now.index.tree.missing().damaged.length > 0) throw before
  return now
}

/**
 * Whether the older tree has every node that is free by now, because the newest one has given it up. The two are not always built alike:
 * a node knows only in memory where its last item went in, and is split there, so later others are joined. And a change that would join
 * two nodes goes on without the other one when the disk doesn't give it. What the newest map has in use was not written over. Where the
 * disk doesn't give that map, any node can be a free one.
 */
function hasWhatIsFree(file: DiskFile, { index }: Found, newest: Int32Array): boolean {
  const used = new BlockSet(SEGMENT_BLOCKS)
  const markSegment = (segment: number, bits: Int32Array): void => {
    used.reach(segment + 1)
    used.addBits(segment, bits)
  }
  try {
    readMap(file, { markSegment }, mapOf(newest))
  } catch (error) {
    if (!isMissing(error)) throw error
  }
  return index.tree.isWhole((block) => used.has(block))
}

/**
 * Which of two trees to go on with, when the older one lacks a commit or a node. `hasAll`: it has what is free by now.
 *
 * Without a gap both have the same files, and the one that lacks fewer nodes has more of them. A node that the newer tree has given up
 * may have been written over since, and that tree has its items in another place. But perhaps not all of it has arrived.
 *
 * With a gap only the newest record may tell of it. And once the log has begun anew, only that one leads to what was saved since. So
 * then a node that both lack is no reason to go back.
 *
 * What only can't be read may be there the next time, and what this goes back from is gone for good. So it stays with the newest tree
 * when that has more commits, or can have a node that is damaged in the older one, unless something is damaged only there. When those
 * commits are left out, `loss` tells. And when the device can't read what the `newest` record needs at all, this goes back only if the
 * older tree lacks nothing that the newer one can have: its log goes on to where that begins, and it has what is free.
 */
function better(before: Found, now: Try, newest: Int32Array, hasAll: boolean): Found {
  const isBehind = before.log.group < newest[R.LOG_GROUP]!
  if (now instanceof Unreadable && (isBehind || !hasAll)) throw now
  if (!isFound(now)) return before
  const [lacks, lacked] = [now.index.tree.missing(), before.index.tree.missing()]
  if (lacks.count < lacked.count) return now
  if (before.hasGap && lacks.count === lacked.count) return now
  const isDamageInBoth = lacks.damaged.every((block) => lacked.damaged.includes(block))
  const hasNode = !hasAll && lacks.damaged.length < lacked.damaged.length
  const hasMore = hasNode || now.log.group > before.log.group
  return isDamageInBoth && hasMore ? now : before
}
/** What a root record leads to, or why it does not. */
type Try = Found | VolumeError | Unreadable
const isFound = (one: Try): one is Found => !(one instanceof Error)
const isComplete = (one: Try): one is Found => isFound(one) && !one.hasGap
function attempt(work: () => Found): Try {
  try {
    return work()
  } catch (error) {
    if (error instanceof VolumeError || error instanceof Unreadable) return error
    throw error
  }
}
/**
 * Contents of the last commit are wrong, but its record says that it counts, and no commit is missing. An unreadable record can only
 * lead to more when a later mount has begun a new log because of these contents.
 */
const hasEveryCommit = (file: DiskFile, one: Try): one is Found =>
  isFound(one) && one.isOnlyHurt === true && !hasNewLog(file, idOf(one.root.words), one.highest)
/** The only way there is, when the device cannot read the other root record. */
function inDoubt(file: DiskFile, only: Try, unread: Unreadable): Found {
  if (!isComplete(only) && !hasEveryCommit(file, only)) throw unread
  return { ...only, doubt: only.index.latest.slice() }
}
function orThrow(only: Try): Found {
  if (!isFound(only)) throw only
  return only
}

/**
 * `words` is the root record to open. `older` is the older one of the two, unless this mount is because of what that lacks.
 *
 * A mount that went on with the older record took the blocks of the newer one's tree for free. When the flush is missing
 * that wrote over the newer record, that record is still there, and the log after it uses blocks which its map has too.
 */
function mount(file: DiskFile, words: Int32Array, newest: Int32Array, older?: Int32Array): Found {
  try {
    return mountFrom(file, words, newest, older)
  } catch (error) {
    if (error instanceof Misfit) throw new Damaged(error.message)
    throw error
  }
}
function mountFrom(
  file: DiskFile,
  words: Int32Array,
  newest: Int32Array,
  older?: Int32Array,
): Found {
  const space = new Space(file)
  const mapBlocks = readMap(file, space, mapOf(words))
  const read = nodeReader(file)
  const top =
    words[R.TREE] === 0
      ? TreeNode.empty(0)
      : Tree.root(read, words[R.TREE]!, words[R.TREE_SUM]!, words[R.TREE_LEVEL]!)
  const index = new Index(new Tree(read, top, Math.max(1, words[R.TREE_NODES]!)))
  if (words[R.TREE] !== 0) startIndex(index, words)
  const place = logPlace(words)
  const held = new Held(space)
  const told = {
    ...toldBy(newest),
    saved: Math.max(words[R.LOG_SAVED]!, newest[R.LOG_SAVED]!),
  }
  const id = idOf(words)
  const isWhole = (group: Int32Array): boolean =>
    contentsLeft([group]).every((run) => contentsAt(file, run) !== undefined)
  const found = SegmentLog.read(
    file,
    id,
    place,
    told,
    (group) => follow(group, index, space, held),
    isWhole,
  )
  held.takenByLog(found.segments)
  const doubt = found.unsure.length > 0 ? index.latest.slice() : undefined
  const log = new SegmentLog(space, id, place, found)
  const known = lossIn(file, id, newest)
  const highest = Math.max(told.saved, found.later.seen, found.here.group, told.seen)
  const loss = lossOf(found, highest, index, known)
  if (found.hasGap)
    index.skipTo(numberAfterGap(index, found.later.groups.concat(loss?.later.groups ?? [])))
  if (loss) held.takenByLog(loss.later.segments)
  const kept = new Kept(space, loss?.later, log.segments)
  held.fit()
  space.fit(held.blocks.concat(kept.own))
  const { hasGap } = found
  const root = new Root(file, words, newest, older)
  writeLoss(root.words, loss)
  // With a gap, something after the last commit proves that a flush has returned for it.
  const again: Volume["repeat"] = (...how) => {
    if (log.group !== found.here.group || !hasGap) return repeat(file, root, log, ...how)
    root.repeat()
    return true
  }
  return {
    space,
    log,
    index,
    root,
    mapBlocks,
    isNew: false,
    loss,
    doubt,
    highest,
    hasGap,
    isOnlyHurt: found.isOnlyHurt,
    kept,
    held,
    repeat: again,
  }
}

/** One more group of the log. It was begun after the flush of the one before. */
function follow(group: Int32Array, index: Index, space: Space, held: Held): void {
  held.flushed()
  const freed: number[] = []
  const placed = (block: number, count: number): void => {
    held.takenAgain(block, count)
    space.markRun(block, count)
  }
  index.apply(group, { placed, freed: (block) => void freed.push(block) })
  held.add(freed)
}

/**
 * Files that were made in the commits after a gap, or in the missing ones, have numbers that nothing here knows of. A new
 * file must not get one of them, or a rescue could give one file the contents of another.
 */
function numberAfterGap(index: Index, groups: readonly Group[]): number {
  const later = new Index(Tree.inMemory())
  for (const { words } of groups) later.apply(words, { placed: () => {}, freed: () => {} })
  return Math.max(index.nextFile, later.nextFile) + NUMBERS_LEFT_OUT
}

/** What to tell the page: of this gap or, when nothing after it can be read, of one that nobody has seen yet. */
function lossOf(
  { hasGap, later, here }: Reader,
  seen: number,
  index: Index,
  known: Loss | undefined,
): Loss | undefined {
  if (!hasGap || (known && later.groups.length === 0)) return known
  return { place: here, seen, since: index.latest.slice(), later }
}

function repeat(
  file: DiskFile,
  root: Root,
  log: SegmentLog,
  unlogged: readonly Int32Array[],
  isLastSaved: boolean,
): boolean {
  root.repeat()
  log.clearNext()
  const last = log.repeat()
  // Each on its own: what the last group has in use is untouched, even when records that are not in the log yet give it up.
  const hasUnlogged = writeAgain(file, contentsLeft(unlogged))
  const hasLast = writeAgain(file, last ? contentsLeft([last]) : [])
  return hasUnlogged && (hasLast || isLastSaved)
}

/**
 * False when the device doesn't give a block, however often it is asked. The rest is written. All looks come at once: everybody
 * who needs the disk waits here, and a page that is left has no time for a pause.
 */
function writeAgain(file: DiskFile, runs: readonly Run[]): boolean {
  let hasAll = true
  for (const run of runs) {
    const pieces = contentsAt(file, run, LOOKS_MOST)
    if (!pieces) throw new Damaged("contents of the last commit")
    for (const { block, bytes } of pieces) writeAll(file, bytes, block * PAGE)
    hasAll &&= sizeOf(pieces) === run.sums.length * PAGE
  }
  return hasAll
}

interface Piece {
  readonly block: number
  readonly bytes: Uint8Array
}
const sizeOf = (pieces: readonly Piece[]): number =>
  pieces.reduce((size, { bytes }) => size + bytes.length, 0)
/**
 * What blocks hold, if it is what their commit wrote. Those that the device cannot read are left out. They may be right, and
 * without them a commit would be given up that was saved. Whoever reads such a page gets an error. `looks`: how often each
 * block is asked for.
 */
function contentsAt(file: DiskFile, run: Run, looks = 1): readonly Piece[] | undefined {
  try {
    return readRun(file, run)
  } catch (error) {
    if (!(error instanceof Unreadable)) throw error
  }
  const { block, sums } = run
  if (sums.length === 1) return looks > 1 ? contentsAt(file, run, looks - 1) : []
  const each = Array.from(sums, (sum, i) =>
    contentsAt(file, { ...run, block: block + i, sums: [sum] }, looks),
  )
  return each.every((pieces) => pieces !== undefined) ? each.flat() : undefined
}
function readRun(file: DiskFile, { block, sums }: Run): readonly Piece[] | undefined {
  const bytes = new Uint8Array(sums.length * PAGE)
  const words = new Int32Array(bytes.buffer)
  if (readAt(file, bytes, block * PAGE) !== bytes.length) return undefined
  const isRight = sums.every(
    (sum, i) => checksum(words, i * PAGE_WORDS, (i + 1) * PAGE_WORDS, block + i) === sum,
  )
  return isRight ? [{ block, bytes }] : undefined
}
