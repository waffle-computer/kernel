/**
 * How the kernel wakes. Every Worker sleeps for a word of its own, which counts how often somebody has called it, and the page has
 * such words too. Whoever calls changes the word first and then wakes whoever sleeps for it.
 */
import { Head } from "../../../kernel/tables/store.ts"
import { AT } from "../lock/tables.ts"
import { LockWatch, wordOf } from "../lock/watch.ts"
import { KernelRows as K } from "../../kernel/core.ts"
import { Happened, type Note, type Rules } from "../threads.ts"

/** Kinds of notes, beyond those of the lock. Each part has more of its own from `FIRST_OF_PART` on. */
export enum Called {
  /** `actor` has changed the word `a`, which somebody may sleep for. */
  CHANGED = 200,
  /** `actor` falls asleep for the word `a`. */
  SLEEPS = 201,
}
export const FIRST_OF_PART = 300

const PAGE_WORDS: ReadonlySet<number> = new Set([K.G.ScreenWake, K.G.OverWake])
/** The disk Worker sleeps for this one. Programs also change it without the lock, when they ask for a save. */
export const DISK_WAKE = AT.base + Head.DISK_WAKE
/** Nobody calls these again for whoever has ended in the middle of a call. */
const NOT_AGAIN: ReadonlySet<number> = new Set(PAGE_WORDS).add(DISK_WAKE)
const isField = (address: number, base: number, words: number, rows: number, field: number) =>
  address >= base && address < base + rows * words && (address - base) % words === field
export const isCall = (address: number): boolean =>
  PAGE_WORDS.has(address) ||
  isField(address, K.WORKER_BASE, K.W.WORDS, K.MAX_WORKERS, K.W.Wake) ||
  isField(address, K.PROC_BASE, K.P.WORDS, AT.processes, K.P.Wake)

/** Also watches the lock, whose rules hold in every part. */
export class CallWatch extends LockWatch {
  override changed(address: number, old: number, now: number): void {
    super.changed(address, old, now)
    if (isCall(address)) this.watching.note(Called.CHANGED, address)
  }
  override sleeps(address: number, limitMs: number): void {
    super.sleeps(address, limitMs)
    if (isCall(address)) this.watching.note(Called.SLEEPS, address)
  }
}

export const CALLED = "parts.called"
/** Whether everybody who sleeps is woken once somebody has called. */
export class Calls {
  /** By the word: who has changed it last. */
  private readonly callers = new Map<number, number>()
  /** The word that this actor has changed, until it does something else. It has woken whoever sleeps by then. */
  private readonly open = new Map<number, number>()
  /** Words that somebody has changed and then ended, so whoever sleeps for them was not woken. */
  private readonly cutShort = new Map<number, number>()
  constructor(private readonly rules: Rules) {}
  add({ actor, kind, a: word, b: missed, step }: Note): void {
    if (kind === Happened.MISSED) return this.missed(actor, missed, step)
    if (kind < 0 && kind !== Happened.DIED) return
    const open = this.open.get(actor)
    this.open.delete(actor)
    if (kind === Happened.DIED && open !== undefined) this.cutShort.set(open, actor)
    if (kind === Called.SLEEPS) this.rules.always(CALLED, true, "")
    if (kind !== Called.CHANGED) return
    this.callers.set(word, actor)
    this.open.set(actor, word)
    this.cutShort.delete(word)
  }
  private missed(actor: number, word: number, step: number): void {
    if (wordOf(word) !== undefined) return
    this.rules.always(
      CALLED,
      this.cutShort.has(word),
      "somebody sleeps on, although it was called",
      `actor ${actor} at step ${step}, and ${this.callers.get(word)} has called it at the word ${word}`,
    )
  }
  /**
   * The page has called every process and every Worker with programs, in case this actor did not come to it. It looks at its own words
   * again after a while. And whoever has asked for a save and ended needs none.
   */
  buried(actor: number): void {
    for (const [word, by] of this.cutShort)
      if (by === actor && !NOT_AGAIN.has(word)) this.cutShort.delete(word)
  }
}
