/**
 * Whether a `read` that waits hears of more keys. When it has some already, it goes on without that once its time is over.
 *
 * It may look only `SOON` after there was something for it. These may take longer, each for its own time and no more:
 * - the reader, while the simulator holds it up;
 * - the reader, while it waits for the lock, whose own rules say whether it gets it;
 * - whoever has to wake it, while the simulator holds that one up;
 * - the page, from the end of that one until it is buried.
 */
import { MICROSECONDS, Seen } from "../../lock/watch.ts"
import { NOBODY } from "../../lock/owners.ts"
import { Called } from "../calls.ts"
import { Happened, type Note, type Rules } from "../../threads.ts"
import { wakeWordOf } from "../tables.ts"
import type { Changed } from "./changed.ts"
import { idleAt, SOON } from "./idle.ts"
import { actorFor, FIRST_PROGRAM, N, Saw } from "./plan.ts"
import {
  ANOTHER_BURIED,
  BEING_TOLD,
  TerminalProperty,
  TOLD_OF_KEYS,
  WAKER_ENDED,
} from "./properties.ts"
import { slotOf } from "./tables.ts"

/** Time that does not count, as `idleAt` counts it. */
interface Span {
  readonly from: number
  until: number
}
/** How much of the time between these two is in one of the spans or more. */
function sharedWith(spans: readonly Span[], from: number, until: number): number {
  let sum = 0
  let end = from
  for (const span of spans.toSorted((one, other) => one.from - other.from)) {
    const start = Math.max(span.from, end)
    end = Math.max(end, Math.min(span.until, until))
    sum += Math.max(0, end - start)
  }
  return sum
}

export class News {
  private readonly reader: number
  /** The reader's place on the list. Others who poll the terminal stand there too. */
  private readonly bit: number
  /** For this one it sleeps. */
  private readonly word: number
  /** It has given the lock back, and only what others tell it brings it back before its time is over. */
  private isWaiting = false
  /**
   * Who has to tell it. That is whoever has taken it off the list of those who wait, for whatever reason: others who have keys for it
   * after that don't find it there. Before that it is the one who has keys, but only until that one gives the lock back.
   */
  private teller = NOBODY
  /** It has not done so yet, and is still in the same call. It may take the lock once more before that, for work that others have left. */
  private isTelling = false
  /** It is on that list. */
  private isListed = false
  /** Since when there has been something for it, as `idleAt` counts. Nothing that happens later changes that while it is there. */
  private since: number | undefined
  /** What doesn't count since the reader has looked. */
  private spans: Span[] = []
  /** Since when it waits for the lock. */
  private lockWait: Span | undefined
  /** Those who had to tell it and have ended, and may have told it nothing. The page wakes everybody when it buries them. */
  private readonly unburied = new Map<number, Span>()

  constructor(
    private readonly rules: Rules,
    program: number,
  ) {
    this.reader = actorFor(program)
    this.bit = 1 << slotOf(program)
    this.word = wakeWordOf({ worker: this.reader - FIRST_PROGRAM })
  }
  add(note: Note): void {
    const { actor, kind, a, b } = note
    if (actor === this.reader) this.reads(note)
    // When that is undone, it is on the list again.
    if (kind === Saw.WAITING && ((a ^ b) & this.bit) !== 0) {
      this.isListed = (b & this.bit) !== 0
      this.tells(this.isListed ? NOBODY : actor)
      this.settles()
    }
    if (kind === N.BURIED) return this.buried(actorFor(a), note)
    if (actor === this.teller) this.goesOn(note)
  }
  private reads(note: Note): void {
    const { kind } = note
    if (this.lockWait) this.lockWait.until = idleAt(note)
    this.lockWait = undefined
    if (kind === N.GOT || kind === N.READ_ENDS || kind === N.FAILED) return this.endsWait()
    if (kind === Happened.HELD) this.holds(note)
    if (kind !== Seen.SLEEPS) return
    this.lockWait = { from: idleAt(note), until: Infinity }
    this.spans.push(this.lockWait)
  }
  /** The teller does something. */
  private goesOn(note: Note): void {
    const { kind, a } = note
    if (!this.isTelling) return
    if (kind === Happened.HELD) return this.holds(note)
    if (kind === Happened.DIED || kind === N.TOLD) return this.ends(note)
    const hasTold = kind === Saw.WOKEN && a === this.word
    const isElsewhere = kind === Called.SLEEPS || N[kind] !== undefined
    if (hasTold || isElsewhere) this.isTelling = false
  }
  private holds(note: Note): void {
    const from = idleAt(note)
    this.spans.push({ from, until: from + note.a })
  }
  private ends(note: Note): void {
    if (this.unburied.has(note.actor)) return
    this.unburied.set(note.actor, { from: idleAt(note), until: Infinity })
    this.settles()
    this.awaits()
  }
  private awaits(): void {
    if (this.since !== undefined && this.unburied.size > 0) this.rules.sometimes(WAKER_ENDED)
  }
  /** Whoever comes with the next keys finds it on the list, so nobody who has ended keeps them from it. */
  private settles(): void {
    if (this.isListed && this.since === undefined) this.unburied.clear()
  }
  private tells(teller: number): void {
    this.teller = teller
    this.isTelling = teller !== NOBODY
  }
  /** When the page buries `ended` it wakes everybody. That may be long before it is through with that burial. */
  private buried(ended: number, note: Note): void {
    const span = this.unburied.get(ended)
    if (span) {
      this.spans.push({ from: span.from, until: idleAt(note) })
      this.unburied.delete(ended)
      return
    }
    // Somebody else, and the reader may have been woken for that before there were keys for it.
    if (this.since !== undefined && this.unburied.size > 0) this.rules.sometimes(ANOTHER_BURIED)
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
    if (this.isListed) this.tells(change.actor)
    if (this.teller !== change.actor) this.rules.sometimes(BEING_TOLD)
    this.since ??= idleAt(change)
    this.awaits()
  }
  /** The keys are gone. */
  forgets(): void {
    this.since = undefined
    this.settles()
  }
  /** The read returned or the process stopped. Neither needs a wake until another try blocks. */
  endsWait(): void {
    this.isWaiting = false
    this.forgets()
  }
  /** It looks now. `hasSome` when it would have done that later by itself. */
  tries(note: Note, hasSome: boolean): void {
    const { since } = this
    const spans = this.spans.concat(Array.from(this.unburied.values()))
    this.isWaiting = false
    this.since = undefined
    this.spans = []
    this.unburied.clear()
    this.tells(NOBODY)
    if (since === undefined) return
    const now = idleAt(note)
    const late = now - since - sharedWith(spans, since, now)
    this.rules.always(
      TerminalProperty.GOES_ON,
      late <= SOON,
      "there were keys for a reader that waited, and nobody told it",
      `it looked ${late / MICROSECONDS} milliseconds late at step ${note.step}`,
    )
    if (hasSome) this.rules.sometimes(TOLD_OF_KEYS)
  }
}
