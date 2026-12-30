import { R } from "../../../store/disk/root.ts"
import type { IoCall } from "./device.ts"
import type { Medium } from "./medium.ts"
import { BLOCK, recordIn, ROOT_BYTES } from "./whole-roots.ts"

/** What a write brings, or what a read finds. A case names one of these to say what it wants to hit. */
export const Aim = {
  /** A root record in a file that has none of the same volume. */
  FIRST_RECORD: "first record",
  /** The newest root record once more, or what the other place has. */
  RECORD_AGAIN: "record again",
  /** A new root record with the mark of a new owner. */
  MARK: "mark",
  /** One that leads to a tree that no root record in the file names. */
  TREE_RECORD: "tree record",
  /** One that says that commits are missing, or that somebody has seen it. */
  LOSS: "loss",
  /** One that says nothing of these. */
  PLAIN_RECORD: "plain record",
  /** A piece of a group in the log. */
  LOG: "log",
  /** The same bytes once more in the same place. */
  LOG_AGAIN: "log again",
  /** The place behind the last group is emptied, and something was there. */
  WIPE: "wipe",
  /** Zeros that take nothing away, or more than one block of them, so that these blocks have a place on the device. */
  ROOM: "room",
  /** The last block of a segment says that all of it has a place. */
  ROOM_MARK: "room mark",
  /** Nodes of a tree. */
  NODE: "node",
  /** Which blocks were in use when a tree was made. */
  SPACE_MAP: "space map",
  CONTENTS: "contents",
  /** The same bytes once more in the same place, as after a mount. */
  CONTENTS_AGAIN: "contents again",
  /** Reads only: the newer and the older one of two whole root records, a place without a whole one, and nothing but zeros. */
  NEWEST_RECORD: "newest record",
  OLDER_RECORD: "older record",
  NO_RECORD: "no record",
  NOTHING: "nothing",
} as const
export type Aim = (typeof Aim)[keyof typeof Aim]

/** A kind of call, and what it is about. */
interface Kind {
  readonly call: IoCall
  readonly what: Aim
}
/**
 * The `nth` call of this kind that is about `what`, counted from the begin of the turn, with its mount. A flush is about all
 * that the turn wrote since the one before.
 */
export interface Target extends Kind {
  readonly nth: number
  /** Count only from the first call of this kind on. What a new owner does before that depends on how old the volume is. */
  readonly since?: Kind
  /** It has to touch this block. */
  readonly block?: number
}

/** Bytes of the file that a call is about. */
export interface Bytes {
  readonly at: number
  readonly length: number
}
export function touches({ at, length }: Bytes, block: number): boolean {
  return at < (block + 1) * BLOCK && at + length > block * BLOCK
}

const BLOCK_WORDS = BLOCK / 4
/**
 * How the blocks of the format begin that say what they are. This is here once more on purpose: with another format, or a new
 * kind of block, a case that names its target has to fail until somebody has looked at it.
 */
const LOG_MAGIC = { at: 1, word: 0x4b4e_4843 } as const
const NODE_MAGIC = { at: 0, word: 0x4544_4f4e } as const
const MAP_MAGIC = { at: 0, word: 0x2050_414d } as const
const ROOM_MAGIC = { at: 0, word: 0x1f7a_d5ee } as const
type Magic = typeof LOG_MAGIC | typeof NODE_MAGIC | typeof MAP_MAGIC | typeof ROOM_MAGIC
const begins = (words: Int32Array, { at, word }: Magic): boolean => words[at] === word

/** Which words of a root record say what. The end of each is the next one that is named here. */
const words = (from: number, to: number): readonly number[] =>
  Array.from({ length: to - from }, (_, index) => from + index)
const MARK_WORDS = words(R.OWNER, R.LOG_BLOCK)
const TREE_WORDS = words(R.TREE, R.NEXT_FILE)
/** The time is two words. */
const LOSS_WORDS = words(R.LOST_BLOCK, R.LOST_SINCE + 2)
const VOLUME_WORDS = words(R.VOLUME, R.VOLUME + 4)
/** These change with every record, and say nothing of its kind. */
const PLAIN_WORDS = words(R.LOG_BLOCK, R.TREE).concat(
  R.GENERATION,
  R.SUM,
  words(R.NEXT_FILE, R.LOST_BLOCK),
)
const KNOWN_WORDS = PLAIN_WORDS.concat(MARK_WORDS, TREE_WORDS, LOSS_WORDS)

/** A piece of the log that says which contents belong to a commit. */
export const isLog = (bytes: Uint8Array): boolean =>
  begins(wordsOf(bytes.subarray(0, 8)), LOG_MAGIC)

const wordsOf = (bytes: Uint8Array): Int32Array =>
  new Int32Array(bytes.slice(0, bytes.length - (bytes.length % 4)).buffer)
const isEmpty = (found: Int32Array): boolean => found.every((word) => word === 0)
const isSame = (a: Int32Array, b: Int32Array): boolean =>
  a.length === b.length && a.every((word, index) => word === b[index])

/** A later write can go over a part of a page. No request is so short that less than this is left of one. */
const RUN_LEAST = 16
/** Two numbers in a row differ in their last bits alone, however many these are. */
function areInARow(word: number, next: number): boolean {
  const others = word ^ next
  return others > 0 && others < BLOCK_WORDS * 2 && (others & (others + 1)) === 0
}
/**
 * What programs write has a pattern that no block of the format has, see `stamped`: each word differs from the one before as two
 * numbers in a row do. Behind the end of a file are zeros. The files of an old folder have the same word everywhere.
 */
function isContents(page: Int32Array): boolean {
  if (page.every((word) => word === page[0])) return true
  let start = 0
  for (let end = 1; end <= page.length; end++) {
    const [word, next] = [page[end - 1]!, page[end]]
    if (next !== undefined && (areInARow(word, next) || (word === 0 && next === 0))) continue
    if (word !== 0 && end - start < RUN_LEAST) return false
    start = end
  }
  return true
}

function pagesOf(all: Int32Array): readonly Int32Array[] {
  const count = Math.ceil(all.length / BLOCK_WORDS)
  return Array.from({ length: count }, (_, page) =>
    all.subarray(page * BLOCK_WORDS, (page + 1) * BLOCK_WORDS),
  )
}
/** Whether all of it is what programs have written, and none of it empty. */
export const areContents = (bytes: Uint8Array): boolean =>
  pagesOf(wordsOf(bytes)).every((page) => !isEmpty(page) && kindOfPage(page) === Aim.CONTENTS)
function kindOfPage(page: Int32Array): Aim | undefined {
  if (begins(page, NODE_MAGIC)) return Aim.NODE
  if (begins(page, MAP_MAGIC)) return Aim.SPACE_MAP
  if (begins(page, ROOM_MAGIC)) return Aim.ROOM_MARK
  return isContents(page) ? Aim.CONTENTS : undefined
}

/**
 * Tells what a call is about from the bytes alone, and from what is in the file. It never asks the store, which would find
 * what it means and not what it does.
 */
export class Aims {
  constructor(private readonly medium: Medium) {}

  /** Nothing when this is no kind of write that anybody knows. */
  ofWrite(from: Uint8Array, at: number): readonly Aim[] | undefined {
    if (at < 2 * BLOCK) return this.ofRecord(from, at)
    const now = wordsOf(from)
    if (begins(now, LOG_MAGIC)) return [this.isThere(now, at) ? Aim.LOG_AGAIN : Aim.LOG]
    if (at % BLOCK !== 0 || from.length % 4 !== 0) return undefined
    const isOne = from.length === BLOCK
    if (isEmpty(now)) return [isOne && !this.isThere(now, at) ? Aim.WIPE : Aim.ROOM]
    const [kind, ...others] = new Set(pagesOf(now).map(kindOfPage))
    if (kind === undefined || others.length > 0) return undefined
    return kind === Aim.CONTENTS && this.isThere(now, at) ? [Aim.CONTENTS_AGAIN] : [kind]
  }

  /** What a read of so many bytes finds. A part of the log is read as a whole, whatever is behind it. */
  ofRead(length: number, at: number): readonly Aim[] {
    const now = this.wordsAt(at, length)
    if (at < 2 * BLOCK && length === ROOT_BYTES) return [this.ofRecordThere(now)]
    if (begins(now, LOG_MAGIC)) return [Aim.LOG]
    if (isEmpty(now)) return [Aim.NOTHING]
    const pages = pagesOf(now).filter((page) => !isEmpty(page))
    return Array.from(new Set(pages.map(kindOfPage))).filter((kind) => kind !== undefined)
  }

  private ofRecord(from: Uint8Array, at: number): readonly Aim[] | undefined {
    const record = recordIn(from, at)
    if (!record) return undefined
    const now = wordsOf(record)
    const [newest, older] = this.records().filter((record) => isOfSameVolume(record, now))
    if (this.isThere(now, at)) return [Aim.RECORD_AGAIN]
    if (!newest) return [Aim.FIRST_RECORD]
    const changed = Array.from(now.keys()).filter((word) => now[word] !== newest[word])
    if (!changed.every((word) => KNOWN_WORDS.includes(word))) return undefined
    const has = (some: readonly number[]): boolean => some.some((word) => changed.includes(word))
    // A new owner can go on with what the older record leads to. That differs from the newest one too, and is no new tree.
    const goesBack = older !== undefined && TREE_WORDS.every((word) => now[word] === older[word])
    const kinds = [
      { kind: Aim.MARK, isSo: has(MARK_WORDS) },
      { kind: Aim.TREE_RECORD, isSo: has(TREE_WORDS) && !goesBack },
      { kind: Aim.LOSS, isSo: has(LOSS_WORDS) },
    ].filter(({ isSo }) => isSo)
    return kinds.length > 0 ? kinds.map(({ kind }) => kind) : [Aim.PLAIN_RECORD]
  }
  /** The whole ones, the newest first. */
  private records(): readonly Int32Array[] {
    return this.medium.wholeRecords().map(wordsOf).toSorted(newerFirst)
  }
  private ofRecordThere(now: Int32Array): Aim {
    const place = this.records().findIndex((record) => isSame(record, now))
    if (place < 0) return Aim.NO_RECORD
    return place === 0 ? Aim.NEWEST_RECORD : Aim.OLDER_RECORD
  }

  private isThere(now: Int32Array, at: number): boolean {
    return isSame(this.wordsAt(at, now.length * 4), now)
  }
  private wordsAt(at: number, length: number): Int32Array {
    const bytes = new Uint8Array(length)
    this.medium.read(bytes, at)
    return wordsOf(bytes)
  }
}
const isOfSameVolume = (a: Int32Array, b: Int32Array): boolean =>
  VOLUME_WORDS.every((word) => a[word] === b[word])
const newerFirst = (a: Int32Array, b: Int32Array): number => b[R.GENERATION]! - a[R.GENERATION]!

/** Knows the calls of a turn by what they are about. */
export class AimCounts {
  /** For each kind of call and what it is about, which calls these were. */
  private readonly calls = new Map<string, number[]>()
  private total = 0
  private last:
    | { readonly call: IoCall; readonly kinds: readonly Aim[]; readonly range: Bytes }
    | undefined
  /** What the turn has written since its last flush. */
  private unflushed = new Set<Aim>()

  wrote(kinds: readonly Aim[]): void {
    for (const kind of kinds) this.unflushed.add(kind)
  }
  flushed(): readonly Aim[] {
    const kinds = Array.from(this.unflushed)
    this.unflushed = new Set()
    return kinds
  }
  count(call: IoCall, kinds: readonly Aim[], range: Bytes): void {
    this.last = { call, kinds, range }
    this.total += 1
    for (const kind of kinds) this.callsOf(call, kind).push(this.total)
  }
  private callsOf(call: IoCall, what: Aim): number[] {
    const key = `${call} ${what}`
    const calls = this.calls.get(key) ?? []
    this.calls.set(key, calls)
    return calls
  }

  /** Whether the last call is the one that is meant. */
  isAt({ call, what, nth, since, block }: Target): boolean {
    if (this.last?.call !== call || !this.last.kinds.includes(what)) return false
    if (block !== undefined && !touches(this.last.range, block)) return false
    const first = since === undefined ? 0 : this.callsOf(since.call, since.what)[0]
    if (first === undefined) return false
    return this.callsOf(call, what).filter((number) => number > first).length === nth + 1
  }
}
