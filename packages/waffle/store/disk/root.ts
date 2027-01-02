import { checksum } from "../log/checksum.ts"
import { PAGE } from "../../kernel/tables/store.ts"
import { Damaged, Outdated, Trouble, VolumeError } from "./damage.ts"
import { type DiskFile, LOOKS_MOST, readAt, Unreadable } from "./disk-file.ts"
import { APART, isRecordThereFrom, isThereFrom } from "./flushes.ts"
import { hasGroupAbove } from "./segment-log.ts"
import { SEGMENT, writeAll } from "./space.ts"

/** "WaffleFS" as it stands in the file. */
const MAGIC = [0x6666_6157, 0x5346_656c] as const
/** What the first one, two or three bytes of a word are, as the file has them. */
const BEGINNINGS = [0xff, 0xffff, 0xff_ffff] as const
const VERSION = 3
/** The same in every version. */
const SUM_SEED = 1
/** What a reader must know beyond this version. None yet. A volume with others is refused, not guessed at. */
const KNOWN_FEATURES = 0
/** Words of the record. It fits in one sector, so a disk writes all of it or nothing. */
const ROOT_WORDS = 32

/** Magic, version and the checksum in the last word keep their places in every version. */
export const R = {
  MAGIC: 0,
  VERSION: 2,
  FEATURES: 3,
  /** A random number for the volume, four words, given once. */
  VOLUME: 4,
  /** The higher of two whole records counts. */
  GENERATION: 8,
  /** A random number, two words. Whoever opens the file writes a new one before anything else of its first commit. */
  OWNER: 9,
  /** Where a mount goes on in the log: the block of the next group, and number and checksum of the one before. */
  LOG_BLOCK: 11,
  LOG_GROUP: 12,
  LOG_SUM: 13,
  /** A group whose flush had returned when this record was written. A log that ends before it has lost something. */
  LOG_SAVED: 14,
  /** The tree as it was at that place: block, checksum and level of its top node, or 0, and how many nodes it has. */
  TREE: 15,
  TREE_SUM: 16,
  TREE_LEVEL: 17,
  TREE_NODES: 18,
  /** The first block of the map of what was in use then, its checksum, and how many blocks it has. */
  MAP: 19,
  MAP_SUM: 20,
  MAP_BLOCKS: 21,
  /**
   * At that place too: the number that no file has had yet, and the time of the latest change, two words. The number can also be newer
   * than the tree. A mount that finds none left says so here with its first save, and then it is one above the last.
   */
  NEXT_FILE: 22,
  LATEST: 23,
  /**
   * When commits were missing in the middle of the log: the block of that place, or 0 when nothing is missing or somebody
   * has seen it. Then the last group before it, the highest one after it, and the time of the latest change before it.
   * The two groups stay when somebody has seen it: what lies between them in the log does not count.
   */
  LOST_BLOCK: 25,
  LOST_AFTER: 26,
  LOST_SEEN: 27,
  LOST_SINCE: 28,
  SUM: 31,
} as const

const VOLUME_WORDS = 4
const OWNER_WORDS = 2
/** The volume's own number, as a text. */
export const volumeId = (root: Int32Array): string =>
  root.subarray(R.VOLUME, R.VOLUME + VOLUME_WORDS).join()
const random = (words: Int32Array, at: number, count: number): void =>
  void crypto.getRandomValues(words.subarray(at, at + count))

/** The record of a volume that holds nothing yet. */
export function firstRoot(logBlock: number): Int32Array {
  const root = new Int32Array(ROOT_WORDS)
  root.set(MAGIC)
  root[R.VERSION] = VERSION
  root[R.LOG_BLOCK] = logBlock
  random(root, R.VOLUME, VOLUME_WORDS)
  random(root, R.OWNER, OWNER_WORDS)
  return root
}

/** The two places take turns, so the record before stays whole while the next one is written. */
const placeOf = (generation: number): number => generation & 1

const Slot = {
  WHOLE: "whole",
  BLANK: "blank",
  TORN: "torn",
  FOREIGN: "foreign",
  NEWER: "newer",
  /** Nobody can tell which of these it is. */
  UNREAD: "unread",
} as const
type Slot = (typeof Slot)[keyof typeof Slot]

function judge(words: Int32Array): Slot {
  if (words.every((word) => word === 0)) return Slot.BLANK
  const isOurs = words[0] === MAGIC[0] && words[1] === MAGIC[1]
  if (!isOurs) return Slot.FOREIGN
  if (words[R.SUM] !== checksum(words, 0, R.SUM, SUM_SEED)) return Slot.TORN
  return words[R.VERSION] === VERSION && (words[R.FEATURES]! & ~KNOWN_FEATURES) === 0
    ? Slot.WHOLE
    : Slot.NEWER
}

const PLACES = [0, PAGE] as const
function wordsAt(file: DiskFile, at: number): Int32Array {
  const words = new Int32Array(ROOT_WORDS)
  readAt(file, new Uint8Array(words.buffer), at)
  return words
}
/** What the two places have, whole or not. */
const wordsOf = (file: DiskFile): Int32Array[] => PLACES.map((at) => wordsAt(file, at))

interface Place {
  readonly words: Int32Array
  readonly state: Slot
  readonly unread?: Unreadable
}
/** The same for a file in which the device cannot read one of them, or both. */
const placesOf = (file: DiskFile): Place[] => PLACES.map((at) => placeAt(file, at))
function placeAt(file: DiskFile, at: number, looks = 1): Place {
  try {
    const words = wordsAt(file, at)
    return { words, state: judge(words) }
  } catch (error) {
    if (!(error instanceof Unreadable)) throw error
    if (looks > 1) return placeAt(file, at, looks - 1)
    return { words: new Int32Array(ROOT_WORDS), state: Slot.UNREAD, unread: error }
  }
}

/** The newest whole record, or undefined for a file that nothing was ever saved in. Anything else throws `VolumeError`. */
export const readRoot = (file: DiskFile): Int32Array | undefined => readRoots(file)[0]

/** The same with the record before it, if that one is whole too. */
export const readRoots = (file: DiskFile): readonly Int32Array[] => findRoots(file).whole

export interface Roots {
  /** Newest first. None in a file that nothing was ever saved in. */
  readonly whole: readonly Int32Array[]
  /** Why there may be another one. */
  readonly unread?: Unreadable
  /** What is left of a record that isn't whole says that so many commits were saved, see `savedByPart`. */
  readonly saved?: number
}
/** The same, and whether the device could read both places. */
export function findRoots(file: DiskFile): Roots {
  const places = placesOf(file)
  const has = (state: Slot): boolean => places.some((place) => place.state === state)
  if (has(Slot.NEWER))
    throw new VolumeError(Trouble.UNKNOWN_VERSION, "this volume was written by another version")
  const whole = places.filter(({ state }) => state === Slot.WHOLE).map(({ words }) => words)
  const unread = places.find((place) => place.unread)?.unread
  if (whole.length > 0)
    return {
      whole: whole.toSorted((a, b) => b[R.GENERATION]! - a[R.GENERATION]!),
      unread,
      saved: savedByPart(places),
    }
  // Before anything is said of a file that may have a record: a new volume would go over it.
  if (unread) throw unread
  // The second record is written with the first commit. Without a trace of it, the first one never got as far as being saved.
  const isNew = places[0]!.state === Slot.BLANK && isBlank(file, 0)
  // Without any record, those of the first commits are missing, although others came. The file's new length can be missing with them.
  // Then it ends where a write of ours ends, and we write only whole words.
  const hasLostBoth =
    places.every(({ state }) => state === Slot.BLANK) &&
    file.getSize() % Int32Array.BYTES_PER_ELEMENT === 0
  if (isNew || hasLostBoth) {
    // The first flush brings a record, and each group begins only after one more flush. A power cut undoes no more than the last
    // few of them, so with a later group in the file, a record was there for good. What took it away is not known.
    if (hasGroupAbove(file, APART)) throw new Damaged("both root records are gone")
    return { whole: [] }
  }
  if (has(Slot.TORN)) throw new Damaged("both root records")
  throw new VolumeError(Trouble.FOREIGN, "this file is not a volume")
}

/**
 * A write that is cut off leaves a place with words of two records, or bytes of two in one word. Both told of commits that were saved, and
 * no such mixture of their two numbers is above the higher one. So a place with a part of a record still tells of commits that are
 * missing. After a start by the older tree, the first save goes over the only record that does.
 */
function savedByPart(places: readonly Place[]): number {
  return places.find(({ state }) => state === Slot.TORN)?.words[R.LOG_SAVED] ?? 0
}

/**
 * Of a file without a root record: has it anything that was saved? Large first saves can have written to any segment. All of the
 * file is read only when nothing is in it, and then the first saves have made it as long as it is.
 */
export function hasRemains(file: DiskFile): boolean {
  const words = new Int32Array(SEGMENT / 4)
  for (let segment = 0; segment * SEGMENT < file.getSize(); segment++)
    if (!isBlank(file, segment, words)) return true
  return false
}

/** Nothing in this segment, except perhaps part of the first record. Files of other kinds may begin with zeros too. */
function isBlank(file: DiskFile, segment: number, words = new Int32Array(SEGMENT / 4)): boolean {
  readAt(file, new Uint8Array(words.buffer), segment * SEGMENT)
  const record = words.subarray(PAGE / 4, PAGE / 4 + ROOT_WORDS)
  if (segment === 0 && isBegun(record)) record.fill(0)
  return words.every((word) => word === 0)
}

/** Part of a record of ours, perhaps no more than the first letters of its name: a browser can stop after any byte. */
function isBegun(record: Int32Array): boolean {
  const [name] = MAGIC
  if (record[0] === name) return true
  const isCut = BEGINNINGS.some((bits) => record[0] === (name & bits))
  return isCut && record.subarray(1).every((word) => word === 0)
}

/** Do two records lead to the same tree and the same place in the log? */
export function leadsToSame(a: Int32Array, b: Int32Array): boolean {
  for (let i: number = R.LOG_BLOCK; i < R.NEXT_FILE; i++)
    if (i !== R.LOG_SAVED && a[i] !== b[i]) return false
  return true
}

/** Nothing can be opened from this place: it is blank or torn, or what its record leads to is not whole. */
const NEVER = Infinity
const otherThan = (place: number): number => 1 - place

/**
 * The root record in use. A change is written to one place, and some commits later to the other. Only then does nothing
 * on disk lead to what was there before the change, whichever of the two is damaged later.
 *
 * One of the two is always left alone that has been on the disk for longer than the last flushes. So as long as only those
 * can be missing, that one leads to all that was saved. Until the other one is as old, whatever changes goes over that.
 */
export class Root {
  /** How many places do not say yet what `words` does. */
  private left = 0
  private isWritten = false
  private settled: (() => void)[] = []
  /** The newest record in the file, or undefined when nothing has been written to this volume yet. */
  private record: Int32Array | undefined
  /** One that did not get there for sure: writing it threw. */
  private attempt: Int32Array | undefined
  /** What is in the two places, whole or not. Undefined for one that nobody has been able to read yet. */
  private there: (Int32Array | undefined)[]
  /** Places that the device cannot read. */
  private readonly unread: Set<number>
  private flushes = 0
  /** From how many flushes on each place can be left as the only one. */
  private readonly safeFrom = [NEVER, NEVER]
  /** The commit of `mustConfirm`, or 0. */
  private unproven = 0
  /**
   * `words` is what the next record will say, and belongs to this from now on. `newest` is the newest one in the file, and
   * `older` the other one, if that leads to the same state.
   */
  constructor(
    private readonly file: DiskFile,
    readonly words: Int32Array,
    newest?: Int32Array,
    older?: Int32Array,
  ) {
    this.record = newest?.slice()
    const places = placesOf(file)
    // The mount has read each record that it brings here. A copy, because `words` can be one of them, and changes.
    const recordAt = (place: number): Int32Array | undefined =>
      [newest, older].find((record) => record && placeOf(record[R.GENERATION]!) === place)?.slice()
    this.there = places.map(({ words, unread }, place) => (unread ? recordAt(place) : words))
    this.unread = new Set(places.flatMap(({ unread }, place) => (unread ? [place] : [])))
    // The next flush can be the first one that has the newest record. The file doesn't say what that one went over: nothing, or
    // a record whose tree is missing. So nobody counts on that.
    const isThere = isThereFrom(1)
    // When this goes on with the older one, commits soon take the blocks of the tree that the newest one leads to.
    if (newest)
      this.safeFrom[placeOf(newest[R.GENERATION]!)] = leadsToSame(newest, words) ? isThere : NEVER
    else this.left = 2
    // The very first record of a volume can be as young as the second one. Any other was left alone when a newer one came.
    if (older)
      this.safeFrom[placeOf(older[R.GENERATION]!)] = older[R.GENERATION] === 1 ? isThereFrom(0) : 0
  }

  /**
   * Nobody can prove that the disk has ever had all of this commit, the last one that the mount has found. A later mount that finds
   * a part of it wrong goes back to the commit before, however many flushes have returned, unless a record says that this one is
   * saved. So from now on a record that does not say it is not good enough to be left as the only one. The device may not give the
   * newest one again either, so in the end both have to say it, see `isConfirmed`.
   */
  mustConfirm(group: number): void {
    this.unproven = group
  }
  get isConfirming(): boolean {
    return this.unproven > 0
  }
  private confirms(place: number): boolean {
    if (!this.isConfirming) return true
    const words = this.there[place]
    return (
      words !== undefined && judge(words) === Slot.WHOLE && words[R.LOG_SAVED]! >= this.unproven
    )
  }
  /** Both records say it, and a flush has returned for them. Or nobody needs that. */
  get isConfirmed(): boolean {
    if (!this.isConfirming) return true
    if (this.isWritten || this.attempt) return false
    return PLACES.every((_, place) => this.confirms(place))
  }

  /** Written, and no flush has returned since. */
  get isOnItsWay(): boolean {
    return this.isWritten
  }
  get isBlank(): boolean {
    return this.record === undefined
  }
  /** The newest record has been on the disk for long enough, and what it went over does not come back any more. */
  get isNewestSafe(): boolean {
    return !this.isWritten && this.isSafe(this.place)
  }
  /**
   * Both records lead to what this goes by, or there has only ever been one. So whatever a power cut takes back, a mount finds the
   * same, and flushes with the records as they are bring them to the disk for good. Both confirm the last commit, if that is needed.
   */
  get isAgreed(): boolean {
    if (this.left > 0 || this.attempt || !this.isNewestInUse || !this.isConfirmed) return false
    return this.isOtherBlank || this.safeFrom[otherThan(this.place)] !== NEVER
  }
  /** That is done, so the next record can go to either place. */
  get isSettled(): boolean {
    return (
      this.isAgreed &&
      this.isNewestSafe &&
      (this.isOtherBlank || this.isSafe(otherThan(this.place)))
    )
  }
  private get isOtherBlank(): boolean {
    return this.there[otherThan(this.place)]?.every((word) => word === 0) ?? false
  }
  /** It leads to what this goes by, so once it is old enough it can be left as the only one. */
  get isNewestInUse(): boolean {
    return this.safeFrom[this.place] !== NEVER
  }
  /** A record that leads to something new can be written, and the other one is good enough if that does not arrive. */
  get isReady(): boolean {
    return this.isSafe(0) || this.isSafe(1)
  }
  private isSafe(place: number): boolean {
    return this.flushes >= this.safeFrom[place]!
  }
  /**
   * From now on something may go where a state before this one has its contents. The newest record is safe, and when only a record
   * keeps the last commit, so is the other one: the device may not give one of the two again.
   */
  get isLasting(): boolean {
    return this.isConfirming ? this.isSettled : this.isNewestSafe
  }
  /** Where the newest record is. */
  private get place(): number {
    return placeOf(this.record?.[R.GENERATION] ?? 0)
  }

  /** Change words of the record. `then` runs when both places have them. */
  change(change: (words: Int32Array) => void, then?: () => void): void {
    // Another write before the flush could hurt the place that is good.
    if (this.isWritten) throw new Error("the root record is on its way to the disk")
    change(this.words)
    this.left = 2
    if (then) this.settled.push(then)
  }

  /** Does the next record go to the other place, or over the newest one? */
  private isOtherNext(): boolean {
    const { place, safeFrom } = this
    if (!this.record || this.isSafe(place)) return true
    const other = safeFrom[otherThan(place)]!
    return this.left === 2 ? other > safeFrom[place]! : other === NEVER
  }

  /** Before a flush: write the record to the next place, if that is due. */
  write(savedGroup: number): void {
    if (this.left === 0 || this.isWritten) return
    const isOther = this.isOtherNext()
    // The place that leads to what was there before has to stay for some more commits.
    if (this.left === 1 && !isOther) return
    const next = this.words.slice()
    next[R.GENERATION] = (this.record?.[R.GENERATION] ?? 0) + (isOther ? 1 : 2)
    next[R.LOG_SAVED] = savedGroup
    next[R.SUM] = checksum(next, 0, R.SUM, SUM_SEED)
    this.attempt = next
    // A write that throws may have torn what was in its place. The next one goes there again, never over the other one.
    const place = placeOf(next[R.GENERATION]!)
    const safeFrom = this.confirms(place) ? this.safeFrom[place]! : NEVER
    this.safeFrom[place] = NEVER
    this.put(next)
    this.safeFrom[place] = safeFrom
    this.landed(next)
  }
  private landed(record: Int32Array): void {
    this.attempt = undefined
    this.there[placeOf(record[R.GENERATION]!)] = record
    this.record = record
    this.words.set(record)
    this.isWritten = true
  }
  /** To write a part of a block a system first reads all of it. So one that cannot be read is written whole. */
  private put(record: Int32Array): void {
    const place = placeOf(record[R.GENERATION]!)
    const bytes = new Uint8Array(this.unread.has(place) ? PAGE : record.byteLength)
    bytes.set(new Uint8Array(record.buffer))
    writeAll(this.file, bytes, place * PAGE)
    this.unread.delete(place)
  }

  /** Write the newest record once more, in its place and as it was: changes since then may lead to what is not saved yet. */
  repeat(): void {
    if (this.record) this.put(this.record)
  }

  /** After every flush. */
  flushed(): void {
    this.flushes++
    const { place } = this
    if (this.isWritten) {
      this.isWritten = false
      this.left--
      const wentOverNothing = this.safeFrom[place] === NEVER
      this.safeFrom[place] = (wentOverNothing ? isThereFrom : isRecordThereFrom)(this.flushes)
    }
    if (this.left > 0 || !this.isSafe(place)) return
    for (const then of this.settled.splice(0)) then()
  }

  /**
   * Before anything goes over a record that the mount could not read: the device is asked for it as often as for any other block. When
   * it is newer than all that the mount knew, nobody has looked at what it leads to. Then it stays, and this throws. Only what we have
   * tried to write there ourselves is no news: it can have got there although the write threw.
   */
  mustBeNewest(): void {
    const { attempt } = this
    const newest = this.record?.[R.GENERATION] ?? 0
    for (const [place, known] of this.there.entries()) {
      // The device can have given it when the mount had already gone by the other one.
      const { words, state } = known
        ? { words: known, state: judge(known) }
        : placeAt(this.file, place * PAGE, LOOKS_MOST)
      if (attempt && isSame(words, attempt)) continue
      const isNewer = state === Slot.WHOLE && words[R.GENERATION]! > newest
      if (isNewer || state === Slot.NEWER)
        throw new Outdated("a root record that could not be read is newer than this mount")
    }
  }

  /**
   * From now on this Worker is the one that writes. Whoever had the volume before can see that, without a flush: they
   * read the file through the same system. The mark stays the same until it is written, as a write that throws may have
   * got there.
   */
  claim(savedGroup: number): void {
    if (!this.attempt) this.change((words) => random(words, R.OWNER, OWNER_WORDS))
    this.write(savedGroup)
  }

  /**
   * The file is open again. Whoever opens the volume writes a new random mark before anything else, so nobody has changed
   * it if each place has all the bytes that we know there, or all of what we last tried to write there. Anything else, also
   * what a write of ours has left in part, ends this mount. So does a place that the device cannot read now, as it could have
   * somebody's mark. What this mount has saved is in the file, and one whole record too.
   */
  isStill(): boolean {
    // The file may end once more here. Then all of this is asked again, so nothing is changed before.
    const now = wordsOf(this.file)
    const { attempt } = this
    const tried = attempt && placeOf(attempt[R.GENERATION]!)
    const hasLanded = tried !== undefined && isSame(now[tried]!, attempt!)
    const known = hasLanded ? this.there.with(tried, attempt!) : this.there
    if (!now.every((words, place) => this.isExpected(words, known[place]))) return false
    this.there = now
    this.attempt = undefined
    if (hasLanded) this.landed(attempt!)
    return true
  }
  /**
   * In a place that the mount could not read, only what can be from before it. Each new owner numbers its record higher than the
   * newest one it finds. When it cannot read that one, it writes over it, in the place that we know.
   */
  private isExpected(words: Int32Array, known: Int32Array | undefined): boolean {
    if (known) return isSame(words, known)
    const slot = judge(words)
    if (slot === Slot.BLANK) return true
    return slot === Slot.WHOLE && words[R.GENERATION]! < (this.record?.[R.GENERATION] ?? 0)
  }
}

const isSame = (a: Int32Array, b: Int32Array): boolean => a.every((word, i) => word === b[i])
