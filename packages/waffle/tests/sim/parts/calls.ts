/**
 * How the kernel wakes. Every Worker sleeps for a word of its own, which counts how often somebody has called it, and the page has
 * such words too. Whoever calls changes the word first and then wakes whoever sleeps for it.
 */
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
const isField = (address: number, base: number, words: number, rows: number, field: number) =>
  address >= base && address < base + rows * words && (address - base) % words === field
const isCall = (address: number): boolean =>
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
  private readonly gone = new Set<number>()
  /** The page makes up for whoever is gone by calling every process and every Worker. It looks at its own words again after a while. */
  private readonly everGone = new Set<number>()
  constructor(private readonly rules: Rules) {}
  add({ actor, kind, a: word, b: missed, step }: Note): void {
    if (kind === Happened.DIED) {
      this.gone.add(actor)
      this.everGone.add(actor)
    }
    if (kind === Called.CHANGED) this.callers.set(word, actor)
    if (kind === Called.SLEEPS) this.rules.always(CALLED, true, "")
    if (kind !== Happened.MISSED || wordOf(missed) !== undefined) return
    const caller = this.callers.get(missed)
    const gone = PAGE_WORDS.has(missed) ? this.everGone : this.gone
    this.rules.always(
      CALLED,
      caller !== undefined && gone.has(caller),
      "somebody sleeps on, although it was called",
      `actor ${actor} at step ${step}, and ${caller} has called it at the word ${missed}`,
    )
  }
  /** The page has made up for whatever this actor did not come to. From then on nobody else is missed because of it. */
  buried(actor: number): void {
    this.gone.delete(actor)
  }
}
