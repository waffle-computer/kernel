/** Who has the lock, by what was stored in its word. */
import { IS_RETIRED, LOCK_NUMBER, LOCK_OWNER, LOCK_WAITERS } from "../../../kernel/tables/store.ts"
import { Happened, type Note, type Rules } from "../threads.ts"
import { FROM_STOPPED, LockProperty } from "./properties.ts"
import { Seen } from "./watch.ts"

export const NOBODY = -1

/**
 * The lock may be taken from somebody in two ways only. Whoever was told to stop before it won the lock has changed nothing, so
 * anybody may take it from there. And the page takes it from somebody who is gone, to undo what that one left half done.
 */
export class Owners {
  /** The actor that has it. */
  holder = NOBODY
  word = 0
  /** Whether the holder was told to stop before it won. */
  isStopped = false
  /** A call was cut off while holding this acquisition. Changes to the waiter bit leave it intact. */
  wasCutOff = false
  /** Numbers whose Workers were told to stop. */
  private readonly told = new Set<number>()
  private readonly gone = new Set<number>()
  /** Who has taken the lock with which word. Each has one of its own, for as long as it lives. */
  private readonly names = new Map<number, number>()
  constructor(
    private readonly rules: Rules,
    private readonly page: number,
  ) {}

  add(note: Note): void {
    const { actor, kind, a, b } = note
    if (kind === Happened.CUT_OFF && actor === this.holder) this.wasCutOff = true
    if (kind === Happened.DIED) this.gone.add(actor)
    if (kind === Seen.MARK) this.mark(a, b)
    if (kind === Seen.LOCK) this.change(note)
  }
  isMarked(number: number): boolean {
    return this.told.has(number)
  }
  isGone(actor: number): boolean {
    return this.gone.has(actor)
  }
  /** Whether the page has the lock, and whoever once took it with this word, without its other bits, is gone. */
  isWithPageAfter(name: number): boolean {
    const actor = this.names.get(name)
    return this.holder === this.page && actor !== undefined && this.isGone(actor)
  }
  private mark(number: number, isTold: number): void {
    if (isTold === IS_RETIRED) this.told.add(number)
    else this.told.delete(number)
  }
  private change({ actor, a: old, b: now, step }: Note): void {
    const { holder, word, rules } = this
    this.word = now
    const wrong =
      old === word ? this.whyNot(actor, old, now) : "the lock was changed without an atomic access"
    const detail = `actor ${actor} changed it from ${old} to ${now} at step ${step}, and ${holder} had it`
    rules.always(LockProperty.ALONE, wrong === undefined, wrong ?? "", detail)
    if ((old & LOCK_OWNER) === (now & LOCK_OWNER)) return
    this.wasCutOff = false
    this.holder = now === 0 ? NOBODY : actor
    this.isStopped = this.isMarked(now & LOCK_NUMBER)
    if (now !== 0) this.checkName(actor, now & LOCK_OWNER, step)
  }
  private checkName(actor: number, name: number, step: number): void {
    const user = this.names.get(name) ?? actor
    this.names.set(name, user)
    this.rules.always(
      LockProperty.ALONE,
      user === actor,
      "somebody took the lock in the name of another one",
      `actor ${actor} at step ${step} as actor ${user}`,
    )
  }
  private whyNot(actor: number, old: number, now: number): string | undefined {
    const { holder, gone } = this
    // Anybody may note that they wait. Nobody takes that back but whoever gets or gives back the lock.
    if ((old & LOCK_OWNER) === (now & LOCK_OWNER))
      return (now & LOCK_WAITERS) === 0 ? "somebody took back that others wait" : undefined
    if (holder === NOBODY || holder === actor) return undefined
    if (this.isStopped) this.rules.sometimes(FROM_STOPPED)
    if (this.isStopped || (actor === this.page && gone.has(holder))) return undefined
    return gone.has(holder)
      ? "somebody took the lock from one that was gone, and the page had not undone its change"
      : "somebody took the lock from one that was at work"
  }
}
