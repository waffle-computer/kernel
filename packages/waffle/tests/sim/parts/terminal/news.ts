/** Whether a `read` that waits hears of more keys. When it has some already, it goes on without that once its time is over. */
import { MICROSECONDS, Seen } from "../../lock/watch.ts"
import { NOBODY } from "../../lock/owners.ts"
import { Called } from "../calls.ts"
import { Happened, type Note, type Rules } from "../../threads.ts"
import type { Changed } from "./changed.ts"
import { idleAt, SOON } from "./idle.ts"
import { actorFor, N, Saw } from "./plan.ts"
import {
  ANOTHER_BURIED,
  BEING_TOLD,
  TerminalProperty,
  TOLD_OF_KEYS,
  WAKER_ENDED,
} from "./properties.ts"
import { slotOf } from "./tables.ts"

/** There are keys, and it can't know until the page has buried somebody. */
const AFTER_THE_BURIAL = Infinity

export class News {
  private readonly reader: number
  /** The reader's place on the list. Others who poll the terminal stand there too. */
  private readonly bit: number
  /** It has given the lock back, and only what others tell it brings it back before its time is over. */
  private isWaiting = false
  /**
   * Who has to tell it. That is whoever has taken it off the list of those who wait, for whatever reason: others who have keys for it
   * after that don't find it there. Before that it is the first one who has keys, but only until that one gives the lock back.
   */
  private teller = NOBODY
  /** It is on that list. */
  private isListed = false
  /**
   * Since when it sleeps for its own word, as `idleAt` counts. Only there can a missing wake keep it. Before that it may still wait
   * for the lock, and whoever has that wakes it.
   */
  private asleepSince: number | undefined
  /** Whoever has to tell it has ended, and may have told it nothing. The page wakes everybody when it buries a Worker. */
  private hasEnded = false
  /** Whose burial it waits for. The teller may be forgotten by then, because what it did was undone. */
  private awaited = NOBODY
  /** Since when it has to know, as `idleAt` counts. */
  private since: number | undefined
  /** Until then the reader or the teller stands still, counted in the same way. */
  private heldUntil = 0

  constructor(
    private readonly rules: Rules,
    program: number,
  ) {
    this.reader = actorFor(program)
    this.bit = 1 << slotOf(program)
  }
  add(note: Note): void {
    const { actor, kind, a, b } = note
    if (actor === this.reader && (kind === N.GOT || kind === N.READ_ENDS || kind === N.FAILED))
      return this.endsWait()
    if (actor === this.reader && kind === Called.SLEEPS) this.asleepSince ??= idleAt(note)
    if (actor === this.reader && kind === Seen.SLEEPS) this.asleepSince = undefined
    // When that is undone, it is on the list again.
    if (kind === Saw.WAITING && ((a ^ b) & this.bit) !== 0) {
      this.isListed = (b & this.bit) !== 0
      this.tells(this.isListed ? NOBODY : actor)
    }
    if (kind === N.BURIED && this.isToldByNow(actorFor(a))) return this.buried(note)
    const isTeller = actor === this.teller
    if (kind === Happened.HELD && (isTeller || actor === this.reader)) this.holds(idleAt(note) + a)
    if (!isTeller || (kind !== Happened.DIED && kind !== N.TOLD)) return
    this.hasEnded = true
    if (this.since !== undefined) this.waitsForTheBurial()
  }
  private waitsForTheBurial(): void {
    this.awaited = this.teller
    this.since = AFTER_THE_BURIAL
    this.rules.sometimes(WAKER_ENDED)
  }
  private tells(teller: number): void {
    this.teller = teller
    this.hasEnded = false
  }
  /** When the page buries `ended` it wakes everybody. That may be long before it is through with that burial. */
  private isToldByNow(ended: number): boolean {
    if (this.hasEnded && ended === this.teller) return true
    if (this.since !== AFTER_THE_BURIAL) return false
    if (ended === this.awaited) return true
    // Somebody else, and the reader may have been woken for that before there were keys for it.
    this.rules.sometimes(ANOTHER_BURIED)
    return false
  }
  private buried(note: Note): void {
    this.tells(NOBODY)
    if (this.since !== undefined) this.since = Math.max(idleAt(note), this.heldUntil)
  }
  private holds(until: number): void {
    this.heldUntil = Math.max(this.heldUntil, until)
    if (this.since !== undefined) this.since = Math.max(this.since, until)
  }
  waits(): void {
    this.isWaiting = true
  }
  /** Whoever left it on the list has nothing to tell it: the keys were thrown away, or that is a fault of its own. */
  unlocks(actor: number): void {
    if (this.isListed && actor === this.teller) this.tells(NOBODY)
  }
  /** There are keys that it could take. */
  comes(change: Changed): void {
    if (!this.isWaiting) return
    if (this.teller === NOBODY) this.tells(change.actor)
    if (this.teller !== change.actor) this.rules.sometimes(BEING_TOLD)
    if (this.hasEnded) return this.waitsForTheBurial()
    this.since ??= Math.max(idleAt(change), this.heldUntil)
  }
  /** The keys are gone. */
  forgets(): void {
    this.since = undefined
  }
  /** The read returned or the process stopped. Neither needs a wake until another try blocks. */
  endsWait(): void {
    this.isWaiting = false
    this.forgets()
  }
  /** It looks now. `hasSome` when it would have done that later by itself. */
  tries(note: Note, hasSome: boolean): void {
    const { since, asleepSince } = this
    this.isWaiting = false
    this.asleepSince = undefined
    this.tells(NOBODY)
    this.heldUntil = 0
    this.forgets()
    if (since === undefined || since === AFTER_THE_BURIAL) return
    const late = asleepSince === undefined ? 0 : idleAt(note) - Math.max(since, asleepSince)
    this.rules.always(
      TerminalProperty.GOES_ON,
      late <= SOON,
      "there were keys for a reader that waited, and nobody told it",
      `it looked ${late / MICROSECONDS} milliseconds late at step ${note.step}`,
    )
    if (hasSome) this.rules.sometimes(TOLD_OF_KEYS)
  }
}
