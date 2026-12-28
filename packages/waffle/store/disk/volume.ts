import {
  Durable,
  ROOT_INO,
  ROOT_MODE,
  checksum,
  FIRST_VOLUME,
  formatFiles,
  Head,
  type Layout,
  MEMORY_SHARE,
  MountField,
  PAGE,
  PAGE_WORDS,
  mountRow,
  putRoot,
  TIME_WORDS,
  Words,
  SYSTEM_PAGES,
} from "../../kernel/core.ts"
import { BlockSet } from "./block-set.ts"
import { Damaged, VolumeError } from "./damage.ts"
import { SharedDisk, type Volume } from "./disk.ts"
import {
  type DiskFile,
  HandleLost,
  isMissing,
  LOOKS_MOST,
  pause,
  readAt,
  SiteCleared,
  Unreadable,
} from "./disk-file.ts"
import { LOSSES_MOST, type OpenFile } from "./disk-loop.ts"
import {
  type Emptied,
  emptyFolder,
  giveAway,
  type Given,
  NOTHING_GIVEN,
  putInode,
} from "./emptied.ts"
import { excessOf } from "./excess.ts"
import { Held } from "./held.ts"
import type { MakeHelpers } from "./helpers.ts"
import { contentsLeft, Index, readInode, type Run } from "./index.ts"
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

/** Between two looks of a start. */
const LOOK_AGAIN_MS = 100
/** The largest number that a word of the tables can have. A larger budget says only that there shall be no limit. */
const MOST_PAGES = 0x7fffffff

/** Pages of volumes in memory that the cache always has room for. */
const inCache = (at: Layout): number => Math.floor(at.pages * MEMORY_SHARE)

const NOTHING = new Int32Array(0)
/** Root and its group. */
const ROOT_USER = 0

/**
 * What a volume has, which is one file, read and put in order. Reads the log and what that changes in the tree, and of the contents
 * only those that came with the last commit. May make the file longer, but writes nothing. When saved commits are missing it goes
 * back to the last one before them, and `loss` tells. Throws a `VolumeError` for a file that is something else, or of a version it
 * does not know, or in which no root record leads to a tree, and `Unreadable` when that may only be because the device failed.
 * `emptied` is a folder that begins without what was in it. When the two root records lead to different trees, what the caller `needs`
 * counts for which one it is. Whoever finds out later that something is missing has no way back.
 */
export function readVolume(file: DiskFile, emptied?: Emptied, needs?: Needs): Volume {
  const roots = findRoots(file)
  // What a start changes in a tree comes first, so `needs` reads the names as the kernel will.
  const begin = (index: Index): Begun => {
    const given = beginIn(index, emptied)
    return { given, folders: needs?.(index) ?? [] }
  }
  const found = roots.whole.length > 0 ? open(file, roots, begin) : create(file)
  const latest = nsAt(found.latest, 0)
  const isUnsure = found.doubt !== undefined || found.given.isUnsure
  return {
    ...found,
    latest,
    isUnsure,
    leftovers: found.given.records,
    nameless: found.index.orphans(),
  }
}
/**
 * Gets `memory`, which nobody has used yet, ready for a volume. Names come when a program needs them. All volumes in memory may have
 * `memoryPages` pages together. The disk keeps those that the cache has no room for, and there the system's own count too. `make`
 * says who works on the tables.
 */
export function showVolume(
  memory: SharedArrayBuffer,
  at: Layout,
  owner: number,
  volume: Volume,
  memoryPages = inCache(at),
  make?: MakeHelpers,
): SharedDisk {
  formatFiles(memory, at, Durable.DISK)
  const w = new Int32Array(memory, at.base * Int32Array.BYTES_PER_ELEMENT)
  w[mountRow(FIRST_VOLUME) + MountField.LIMIT] = Math.min(memoryPages, MOST_PAGES)
  const made = new Words()
  made.push(...volume.leftovers)
  showRoot(volume.index, w, at, made)
  const places = Math.max(0, memoryPages + SYSTEM_PAGES - inCache(at))
  return new SharedDisk(memory, at, owner, { ...volume, leftovers: made.taken() }, places, make)
}
/** `made` gets the top directory when the volume has none yet. */
export function showRoot(
  { tree, nextFile, latest }: Index,
  w: Int32Array,
  at: Layout,
  made: Words,
): void {
  // Also when nothing is left of the volume: the files that are gone had numbers too.
  w[Head.NEXT_FILE] = nextFile
  const inode = readInode(tree, ROOT_INO)
  if (inode) return putRoot(w, at, { inode, latest })
  const now = w.slice(Head.LATEST, Head.LATEST + TIME_WORDS)
  putInode(made, ROOT_INO, emptyFolder(ROOT_MODE, ROOT_USER, now))
}
/** The disk Worker's part of opening a volume: reads it, or makes it new, and gets `memory` ready for it. */
export const openVolume = (
  memory: SharedArrayBuffer,
  at: Layout,
  owner: number,
  file: DiskFile,
  memoryPages?: number,
  emptied?: Emptied,
  make?: MakeHelpers,
  needs?: Needs,
): SharedDisk => showVolume(memory, at, owner, readVolume(file, emptied, needs), memoryPages, make)

/**
 * Nothing opens without the top folder and the list of files without a name, nor without the name of a folder that begins empty. That one
 * is given away here.
 */
function beginIn(index: Index, emptied: Emptied | undefined): Given {
  index.orphans()
  index.tree.find(ROOT_INO, Item.INODE, 0)
  return emptied ? giveAway(index, emptied) : NOTHING_GIVEN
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
  make?: MakeHelpers,
): SharedDisk {
  const space = new Space(file, places)
  const found = { ...create(file, space), held: new Held(space, 0) }
  const volume = { ...found, latest: 0n, leftovers: NOTHING, nameless: [] }
  return new SharedDisk(memory, at, owner, volume, places + SYSTEM_PAGES, make)
}

/**
 * Reads a volume from a file that the browser can end meanwhile, and answers what `use` makes of it. That also needs the file: a disk
 * can make it longer. When the file ends, all of it is done again from the start. `use` sees the volume when its tree is chosen already.
 * So whatever it can refuse has to be in `needs` too.
 */
export async function readWithRetries<T>(
  file: OpenFile,
  use: (volume: Volume) => T,
  emptied?: Emptied,
  needs?: Needs,
): Promise<T> {
  let [looks, losses] = [0, 0]
  for (;;) {
    let isLost = false
    try {
      const volume = readVolume(file, emptied, needs)
      const used = use(volume)
      if (!volume.isUnsure || ++looks === LOOKS_MOST) return used
    } catch (error) {
      isLost = error instanceof HandleLost
      if (!isLost && !(error instanceof Unreadable)) throw error
      if (isLost ? ++losses > LOSSES_MOST : ++looks === LOOKS_MOST) throw error
    }
    if (!isLost) await pause(LOOK_AGAIN_MS)
    else if (!(await file.reopen())) throw new SiteCleared()
  }
}

interface Found extends Omit<Volume, "latest" | "leftovers" | "nameless">, Begun {
  /** Only contents of the last commit are missing, as far as the log tells. */
  readonly isOnlyHurt?: boolean
  /** As `Index.latest` was before the start changed anything. */
  readonly latest: Int32Array
}
/** What a start has done with a tree before anybody uses that. */
interface Begun {
  /** What it has given away. */
  readonly given: Given
  /** What the caller `needs`. */
  readonly folders: readonly number[]
}
const NOT_BEGUN: Begun = { given: NOTHING_GIVEN, folders: [] }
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
  const index = new Index(tree)
  const root = new Root(file, words)
  const kept = new Kept(space, undefined, [])
  return {
    space,
    log,
    index,
    latest: index.latest.slice(),
    ...NOT_BEGUN,
    root,
    mapBlocks: [],
    isNew: true,
    loss,
    doubt: undefined,
    beforeLast: new Int32Array(TIME_WORDS),
    highest: 0,
    hasGap: false,
    clearAfterClaim: false,
    kept,
    held: new Held(space),
    repeat: (...how) => repeat(file, root, log, ...how),
  }
}

/**
 * Both records can lead to different trees: a new tree is written, and flushed, before the first record names it, and only
 * some commits later the second one does. So the older record leads to the same state, and what it needs has been on the
 * disk for longer. The newer one is tried only when that way lacks a commit, or a node, or doesn't open.
 *
 * What can't be read now may be right, or damaged. The first save goes over one of the two records, so only what is really damaged, or
 * missing, may decide which. Where something else would decide, this throws `Unreadable` and the caller looks again. There is one
 * exception: a newest tree without damage counts, also when nodes of it can't be read, and when nothing is wrong with the older one but
 * that something can't be read. If only the older one's blocks come back, that has cost files. But otherwise a volume would stay closed
 * as long as one node of the newest tree can't be read. `two-trees.test.ts` goes through these lines.
 *
 * | The older way                      | The newest way                             | The start goes by                       |
 * | ---------------------------------- | ------------------------------------------ | --------------------------------------- |
 * | has all commits and nodes          | isn't tried                                | the older one                           |
 * | is damaged                         | opens                                      | the newest one, whatever that lacks     |
 * | is damaged                         | can't be read                              | neither, it looks again                 |
 * | is damaged                         | is damaged                                 | neither, the volume is damaged          |
 * | can't be read                      | opens without damage                       | the newest one                          |
 * | can't be read                      | anything else                              | neither, it looks again                 |
 * | lacks a commit or a node           | is damaged                                 | the older one                           |
 * | lacks something that the other has | can't be read                              | neither, it looks again                 |
 * | lacks nothing that the other has   | can't be read                              | the older one                           |
 * | lacks something that the other has | opens, has no damage of its own            | the newest one                          |
 * | lacks nothing that the other has   | opens, has no damage of its own            | the newest one, unless that lacks nodes |
 * | lacks a commit or a node           | has damage of its own                      | the one that lacks fewer nodes          |
 * | lacks a commit or a node           | the same, and which one that is depends on | neither, it looks again                 |
 * |                                    | nodes that can't be read                   |                                         |
 *
 * "Lacks a commit": its log has a gap, and `loss` tells of it. Both ways can lead to the same gap, also when only the newest record says
 * that there is one: the first save may go over that, see `savedByPart`. "Lacks a node": see `hasWhatIsFree`. "Is damaged" and "can't be
 * read" are about what that way can't do without: the top of its tree, its map, its log, each node that the log changes, and what the
 * caller `needs`. For the last of these nobody waits when the newest tree lacks more nodes whatever comes back. Damage "of its own" is in
 * another node, and not in one that is damaged for the other way too. When both lack as many nodes, the newest one counts after a gap, and
 * else the older one.
 *
 * When a commit is missing, perhaps only the newest record or a later commit tells of that. If the device cannot read a place
 * that could be the one, nobody knows, and then `doubt` tells.
 *
 * When the device cannot read one of the records, nobody knows where that one leads. The start goes by the other one only when this
 * way has every node and lacks no commit that it can tell of. Otherwise it looks again, see `inDoubt`. The last saved commit can be
 * missing all the same, when only the other record tells of that, and the `doubt` stands for it. The first save asks for that record
 * once more before it goes over it, see `Root.mustBeNewest`.
 *
 * `begin` changes each tree that is tried as the start will, and throws when something is missing that the start needs. All of it is in
 * memory only.
 */
export function open(
  file: DiskFile,
  roots: Roots,
  begin: (index: Index) => Begun = () => NOT_BEGUN,
): Found {
  const [newest, older] = roots.whole
  const go = (words: Int32Array, last?: Int32Array): Found => {
    const found = mount(file, words, newest!, last, roots)
    return { ...found, ...begin(found.index) }
  }
  if (!older || leadsToSame(newest!, older)) {
    const only = attempt(() => go(newest!, older))
    return roots.unread ? inDoubt(file, only, roots.unread) : orThrow(only)
  }
  const before = attempt(() => go(older, older))
  const hasFree = isFound(before) && hasWhatIsFree(file, before, newest!)
  if (isComplete(before) && hasFree) return before
  // Nothing else is left to go back to. So where this tree is not whole, only what needs that place fails.
  if (before instanceof VolumeError) return go(newest!)
  const now = attempt(() => go(newest!))
  if (isFound(before)) {
    const group = isFound(now) ? now.log.group : newest![R.LOG_GROUP]!
    const hasMore = !hasFree || group > before.log.group
    if (isFound(now)) return better(before, now, hasMore)
    if (now instanceof Unreadable && hasMore) waitForBetter(file, before, newest!, now)
    return before
  }
  // The older tree may have what is damaged in this one. It never leads to more commits.
  if (!isFound(now) || now.index.tree.missing().damaged.length > 0) throw before
  return now
}

/**
 * Blocks of the older tree can be in use again while the flushes with the second record may still be missing. Applying the log to that
 * tree reads nearly every node that the newer one has given up, and one that was written over is damage. But the two are not always
 * built alike. A node knows only in memory where its last item went in, and is split there, so later others are joined. And a change
 * that would join two nodes goes on without the other one when the disk doesn't give it.
 *
 * So this tells whether the older tree has every node that is free by now: what the newest map has in use was not written over. Where
 * the disk doesn't give that map, each node counts as free. Whoever leaves any out loses files without noticing.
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

/** Whether the newest of two trees lacks fewer nodes, and how sure that is, see `Excess`. */
function compare(before: Found, now: Found) {
  const [lacks, lacked] = [now.index.tree.missing(), before.index.tree.missing()]
  const more = excessOf(lacks, lacked)
  const isBetter = (count: number): boolean => count < 0 || (count === 0 && before.hasGap)
  return {
    hasOwnDamage: lacks.damaged.some((block) => !lacked.damaged.includes(block)),
    isBetter: isBetter(more.now),
    canBeBetter: isBetter(more.least),
    canBeWorse: !isBetter(more.most),
    unread: more.unread,
  }
}
/** Which of two ways to go when the older one lacks a commit or a node, see `open`. `hasMore`: the newest one has something it lacks. */
function better(before: Found, now: Found, hasMore: boolean): Found {
  const { hasOwnDamage, isBetter, canBeBetter, canBeWorse, unread } = compare(before, now)
  if (hasMore && !hasOwnDamage) return now
  if (hasOwnDamage && canBeBetter && canBeWorse) throw unread
  return isBetter ? now : before
}
/**
 * Throws `why` the newest way can't be read, unless its tree is the worse one whatever comes back later. The tree can be there also when
 * something in it can't be read that the caller `needs`.
 */
function waitForBetter(file: DiskFile, before: Found, newest: Int32Array, why: Unreadable): void {
  const now = attempt(() => mount(file, newest, newest))
  if (!isFound(now) || compare(before, now).canBeBetter) throw why
}

/**
 * Reads what a volume can't be opened without. Throws when the disk doesn't have a part of it, or doesn't give it now. A folder that begins
 * empty is so already. Answers the folders in which the caller looks for names first, see `Volume.folders`.
 */
export type Needs = (index: Index) => readonly number[]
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
/**
 * The only way there is, when the device cannot read the other root record. The first save goes over that one, so this way has to lack
 * nothing that it can tell of: no commit, and no node. Whether the last saved commit is missing, only the other record may say. The
 * doubt stands for that.
 */
function inDoubt(file: DiskFile, only: Try, unread: Unreadable): Found {
  if (!isComplete(only) && !hasEveryCommit(file, only)) throw unread
  if (!only.index.tree.isWhole(() => false)) throw unread
  return only
}
function orThrow(only: Try): Found {
  if (!isFound(only)) throw only
  return only
}

/**
 * `words` is the root record to open. `older` is the older one of the two, unless this mount is because of what that lacks.
 * `roots` says whether one was unreadable and what part of a torn record survived.
 *
 * A mount that went on with the older record took the blocks of the newer one's tree for free. When the flush is missing
 * that wrote over the newer record, that record is still there, and the log after it uses blocks which its map has too.
 */
function mount(
  file: DiskFile,
  words: Int32Array,
  newest: Int32Array,
  older?: Int32Array,
  roots?: Roots,
): Found {
  try {
    return mountFrom(file, words, newest, older, roots)
  } catch (error) {
    if (error instanceof Misfit) throw new Damaged(error.message)
    throw error
  }
}
function mountFrom(
  file: DiskFile,
  words: Int32Array,
  newest: Int32Array,
  older: Int32Array | undefined,
  roots?: Roots,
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
  const saved = Math.max(words[R.LOG_SAVED]!, newest[R.LOG_SAVED]!)
  const part = roots?.saved ?? 0
  const told = { ...toldBy(newest), saved: Math.max(saved, part) }
  const id = idOf(words)
  let hasUnread = false
  const isPresent = (run: Run): boolean => {
    const pieces = contentsAt(file, run)
    if (!pieces) return false
    hasUnread ||= sizeOf(pieces) !== run.sums.length * PAGE
    return true
  }
  const isWhole = (group: Int32Array): boolean => {
    // If the last commit is left out, the next check is for its predecessor.
    hasUnread = false
    return contentsLeft([group]).every(isPresent)
  }
  let beforeLast = index.latest.slice()
  const found = SegmentLog.read(
    file,
    id,
    place,
    told,
    (group) => {
      beforeLast = index.latest.slice()
      follow(group, index, space, held)
    },
    isWhole,
  )
  held.takenByLog(found.segments)
  const latest = index.latest.slice()
  const doubtSince = hasUnread ? beforeLast : latest
  const unreadRoot = roots?.unread !== undefined
  const doubt = unreadRoot || found.unsure.length > 0 ? doubtSince : undefined
  const log = new SegmentLog(space, id, place, found)
  const known = lossIn(file, id, newest)
  // No checksum says that all of `part` is right. So it only proves that one commit is missing.
  const { group } = found.here
  const highest = Math.max(saved, found.later.seen, part > group ? group + 1 : group, told.seen)
  const since = found.isHurt ? beforeLast : latest
  const loss = lossOf(found, highest, since, known)
  // An earlier mount may have seen more files. Even the new /tmp needs a fresh number.
  if (found.hasGap)
    index.skipTo(numberAfterGap(index, found.later.groups.concat(loss?.later.groups ?? [])))
  else if (found.leftOut || doubt)
    index.skipTo(numberAfterGap(index, found.leftOut ? [found.leftOut] : []))
  if (loss) held.takenByLog(loss.later.segments)
  const kept = new Kept(space, loss?.later, log.segments)
  held.fit()
  space.fit(held.blocks.concat(kept.own))
  const { hasGap } = found
  const root = new Root(file, words, newest, older)
  // A skipped group, even a single valid chunk of it, can be the only proof that its predecessor was saved.
  // With a gap the old log stays intact and the next commit goes elsewhere.
  const provesSave = found.leftOut !== undefined || found.later.seen > group
  if (!hasGap && provesSave) root.mustConfirm(group)
  // Even an idle mount repeats the last commit. Check the unread record before clearing the log.
  const clearAfterClaim = !hasGap && (provesSave || unreadRoot)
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
    latest,
    ...NOT_BEGUN,
    root,
    mapBlocks,
    isNew: false,
    loss,
    doubt,
    beforeLast,
    highest,
    hasGap,
    clearAfterClaim,
    isOnlyHurt: found.isHurt && !found.isCut,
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
  since: Int32Array,
  known: Loss | undefined,
): Loss | undefined {
  if (!hasGap || (known && later.groups.length === 0)) return known
  return { place: here, seen, since, later }
}

function repeat(
  file: DiskFile,
  root: Root,
  log: SegmentLog,
  unlogged: readonly Int32Array[],
  isLastSaved: boolean,
  deferClear: boolean,
): boolean {
  root.repeat()
  if (!deferClear) log.clearNext()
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
