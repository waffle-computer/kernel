/** Record lock ownership, waits, wakes and retirement at the access that changes them. */
import type { Watch, Watching } from "../threads.ts"
import { Head, IS_RETIRED } from "../../../kernel/tables/store.ts"
import { OpenWords } from "./open-words.ts"
import { AT } from "./tables.ts"

/** Kinds of notes, beyond those of any program. */
export enum Seen {
  /** The lock was `a` and is `b`. */
  LOCK = 100,
  /** Actor sleeps on the lock for at most `b` microseconds. */
  SLEEPS = 102,
  /** It has woken these actors, as bits, that slept for `a`. */
  WAKES = 103,
  /** Whoever has the number `a` in the lock is told to stop, or, when `b` is 0, may begin. */
  MARK = 104,
  /** The word in which whoever changes the tables says so was `a` and is `b`. Only builds that check the lock have it. */
  WORKS = 105,
  /** Nobody has the lock, and the word at `a` says that a change is not over. It is `b`. */
  UNSETTLED = 106,
}
/** The word for which somebody sleeps. */
export enum For {
  LOCK = 0,
}
export const MICROSECONDS = 1000
/** An endless sleep has no number that fits. */
const ENDLESS = 2 ** 31 - 1
export const LOCK = AT.base + Head.LOCK
export const AT_WORK = AT.base + Head.AT_WORK
const MARKS = AT.base + Head.RETIRED
const END_OF_MARKS = AT.base + Head.DISK_HOLD

const bitsOf = (actors: readonly number[]): number =>
  actors.reduce((bits, actor) => bits | (1 << actor), 0)
/** Only waits on the lock belong to this observer. */
export const wordOf = (address: number): For | undefined =>
  address === LOCK ? For.LOCK : undefined

const isMark = (address: number): boolean => address >= MARKS && address < END_OF_MARKS
/** Whether what happens to the lock can depend on this word. */
export const isAboutLock = (address: number): boolean =>
  wordOf(address) !== undefined || isMark(address)

export class LockWatch implements Watch {
  private readonly open = new OpenWords()
  constructor(protected readonly watching: Watching) {}
  /** The host says atomically who is at work. The core takes it back with a plain store. */
  stored(address: number, old: number, now: number): void {
    const { watching } = this
    if (address === AT_WORK) watching.note(Seen.WORKS, old, now)
    const wrong = this.open.stored(address, now)
    if (wrong !== undefined) watching.note(Seen.UNSETTLED, wrong, watching.peek(wrong))
  }
  changed(address: number, old: number, now: number): void {
    const { watching } = this
    if (address === LOCK) watching.note(Seen.LOCK, old, now)
    if (isMark(address) && ((old ^ now) & IS_RETIRED) !== 0)
      watching.note(Seen.MARK, address - MARKS, now & IS_RETIRED)
    this.stored(address, old, now)
  }
  sleeps(address: number, limitMs: number): void {
    const what = wordOf(address)
    if (what === undefined) return
    this.watching.note(Seen.SLEEPS, what, Math.min(limitMs * MICROSECONDS, ENDLESS))
  }
  wakes(address: number, actors: readonly number[]): void {
    const what = wordOf(address)
    if (what === undefined || actors.length === 0) return
    this.watching.note(Seen.WAKES, what, bitsOf(actors))
  }
}
