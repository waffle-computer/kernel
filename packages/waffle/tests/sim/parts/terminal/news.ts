/** Whether a `read` that waits hears of more keys. When it has some already, it goes on without that once its time is over. */
import { MICROSECONDS } from "../../lock/watch.ts"
import { NOBODY } from "../../lock/owners.ts"
import { Happened, type Note, type Rules } from "../../threads.ts"
import type { Changed } from "./changed.ts"
import { idleAt, SOON } from "./idle.ts"
import { N } from "./plan.ts"
import { TerminalProperty, TOLD_OF_KEYS } from "./properties.ts"

export class News {
  /** It has given the lock back, and only what others tell it brings it back before its time is over. */
  private isWaiting = false
  /** Who has last had keys for it, and has to say so. */
  private teller = NOBODY
  /** Since when it has to know, as `idleAt` counts. */
  private since: number | undefined
  /** Until then the reader stands still, counted in the same way. */
  private heldUntil = 0

  constructor(
    private readonly rules: Rules,
    private readonly reader: number,
  ) {}
  add(note: Note): void {
    const { actor, kind, a } = note
    const isTeller = this.since !== undefined && actor === this.teller
    if (kind === Happened.HELD && (isTeller || actor === this.reader)) this.holds(idleAt(note) + a)
    // The next one who looks after the terminal tells it then, whenever that is.
    if (isTeller && (kind === Happened.DIED || kind === N.TOLD)) this.forgets()
  }
  private holds(until: number): void {
    this.heldUntil = Math.max(this.heldUntil, until)
    if (this.since !== undefined) this.since = Math.max(this.since, until)
  }
  waits(): void {
    this.isWaiting = true
  }
  /** There are keys that it could take. */
  comes(change: Changed): void {
    if (!this.isWaiting) return
    this.teller = change.actor
    this.since ??= Math.max(idleAt(change), this.heldUntil)
  }
  /** The keys are gone, or it is stopped and looks again when it goes on. */
  forgets(): void {
    this.since = undefined
  }
  /** It looks now. `hasSome` when it would have done that later by itself. */
  tries(note: Note, hasSome: boolean): void {
    const { since } = this
    this.isWaiting = false
    this.forgets()
    if (since === undefined) return
    const late = idleAt(note) - since
    this.rules.always(
      TerminalProperty.GOES_ON,
      late <= SOON,
      "there were keys for a reader that waited, and nobody told it",
      `it looked ${late / MICROSECONDS} milliseconds late at step ${note.step}`,
    )
    if (hasSome) this.rules.sometimes(TOLD_OF_KEYS)
  }
}
