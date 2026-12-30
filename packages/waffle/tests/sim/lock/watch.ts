/** Writes down what happens to the lock, to the word that counts turns, and to the marks that tell Workers to stop, in the moment in which it happens. */
import type { Watch, Watching } from "../threads.ts"
import { Head, IS_RETIRED, PAGE_WAITS } from "../../../kernel/tables/store.ts"
import { AT } from "./tables.ts"

/** Kinds of notes, beyond those of any program. */
export enum Seen {
  /** The lock was `a` and is `b`. */
  LOCK = 100,
  /** The same for the word that counts turns. */
  TURNS = 101,
  /**
   * `actor` falls asleep for `a`, a `For`, and for `b` microseconds at the most. Before that it has looked at the turns `d` times in
   * a row and found the mark of the page each time.
   */
  SLEEPS = 102,
  /** It has woken these actors, as bits, that slept for `a`. */
  WAKES = 103,
  /** Whoever has the number `a` in the lock is told to stop, or, when `b` is 0, may begin. */
  MARK = 104,
  /** The word in which whoever changes the tables says so was `a` and is `b`. Only builds that check the lock have it. */
  WORKS = 105,
}
/** The word for which somebody sleeps. */
export enum For {
  LOCK = 0,
  TURN = 1,
}
export const MICROSECONDS = 1000
/** An endless sleep has no number that fits. */
const ENDLESS = 2 ** 31 - 1
export const LOCK = AT.base + Head.LOCK
const TURNS = AT.base + Head.TURNS
export const AT_WORK = AT.base + Head.AT_WORK
const MARKS = AT.base + Head.RETIRED
const END_OF_MARKS = AT.base + Head.DISK_HOLD

const bitsOf = (actors: readonly number[]): number =>
  actors.reduce((bits, actor) => bits | (1 << actor), 0)
/** For which of the two this is, or neither. */
export function wordOf(address: number): For | undefined {
  if (address === LOCK) return For.LOCK
  return address === TURNS ? For.TURN : undefined
}

const isMark = (address: number): boolean => address >= MARKS && address < END_OF_MARKS
/** Whether what happens to the lock can depend on this word. */
export const isAboutLock = (address: number): boolean =>
  wordOf(address) !== undefined || isMark(address)

export class LockWatch implements Watch {
  /** Since it gave the lock back or wanted to sleep. */
  private looks = 0
  constructor(protected readonly watching: Watching) {}
  loaded(address: number, value: number): void {
    if (address === TURNS) this.looks = (value & PAGE_WAITS) === 0 ? 0 : this.looks + 1
  }
  staysAwake(address: number): void {
    if (address === TURNS) this.looks = 0
  }
  /** The core in TypeScript says atomically who is at work. The one in Rust takes it back with a plain store. */
  stored(address: number, old: number, now: number): void {
    if (address === AT_WORK) this.watching.note(Seen.WORKS, old, now)
  }
  changed(address: number, old: number, now: number): void {
    const { watching } = this
    if (address === LOCK) {
      this.looks = 0
      watching.note(Seen.LOCK, old, now)
    }
    if (address === TURNS) watching.note(Seen.TURNS, old, now)
    if (isMark(address) && ((old ^ now) & IS_RETIRED) !== 0)
      watching.note(Seen.MARK, address - MARKS, now & IS_RETIRED)
    this.stored(address, old, now)
  }
  sleeps(address: number, limitMs: number): void {
    const what = wordOf(address)
    if (what === undefined) return
    this.watching.note(Seen.SLEEPS, what, Math.min(limitMs * MICROSECONDS, ENDLESS), this.looks)
    this.looks = 0
  }
  wakes(address: number, actors: readonly number[]): void {
    const what = wordOf(address)
    if (what === undefined || actors.length === 0) return
    this.watching.note(Seen.WAKES, what, bitsOf(actors))
  }
}
