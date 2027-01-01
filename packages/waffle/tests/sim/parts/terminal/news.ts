/**
 * Whether a `read` that waits is awake when it has to be. That is as soon as there are keys for it, and as soon as it was let go on
 * after a stop, whatever there is then. When it has some keys already, it goes on without that once its time is over.
 *
 * Time passes only while nobody can go on. From the moment in which it has to look, until it does or its wait ends in another way,
 * each such stretch makes it later, unless one of these stands still in it:
 * - the reader, because the simulator holds it up, because its process is stopped, or because it waits for the lock, which has rules of
 *   its own;
 * - whoever has to wake it, because the simulator holds that one up in the same call, and only if that call does wake it;
 * - the page, which has not buried one who had to wake it and has ended.
 *
 * Neither its end nor another stop takes back what was late before.
 */
import { P } from "../../../../kernel/tables/layout.ts"
import { IS_RETIRED } from "../../../../kernel/tables/store.ts"
import { MICROSECONDS, Seen } from "../../lock/watch.ts"
import { NOBODY } from "../../lock/owners.ts"
import { Called } from "../calls.ts"
import { Happened, type Note, type Rules } from "../../threads.ts"
import { rowOf, wakeWordOf } from "../tables.ts"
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

/** Its wait was over, or what it waited for was gone, while whoever had to tell it was still held up in its call. */
interface Look {
  readonly step: number
  /** It was so late if that call does not tell it. */
  readonly late: number
  readonly cause: string
}
const NOT_TOLD = "there were keys for a reader that waited, and nobody told it"
const NOT_CONTINUED = "a reader was let go on after a stop, and nobody woke it"

/** After these the reader does nothing more at the terminal. */
const LEAVES: ReadonlySet<number> = new Set([N.DONE, N.FAILED, N.KILLED, N.TOLD, Happened.DIED])

export class News {
  private readonly reader: number
  /** The reader's place on the list. Others who poll the terminal stand there too. */
  private readonly bit: number
  /** For this one it sleeps. */
  private readonly word: number
  /** Whoever wakes it changes this one first, also when the page has ended it meanwhile. Only then does it look for its Worker. */
  private readonly process: number
  /** It has given the lock back, and only what others tell it brings it back before its time is over. */
  private isWaiting = false
  /** It is through, or its process or its Worker has ended. It needs nothing any more. */
  private isGone = false
  /** It is on the list of those who wait. */
  private isListed = false
  private waitsForLock = false
  /** Its process is stopped, or somebody is about to do that and may be held up before it counts. The reader sees that at once. */
  private isStopped = false
  /** Whom the simulator holds up. */
  private readonly held = new Set<number>()

  /**
   * Who has to tell it. That is whoever has taken it off the list, for whatever reason: others who have keys for it after that don't
   * find it there. Before that it is the one who has keys, but only until that one gives the lock back.
   */
  private teller = NOBODY
  /** That one is still in the same call. It may take the lock once more in it, for work that others have left. */
  private isTelling = false
  /** It has changed the reader's word. What is left is to wake it. */
  private hasCalled = false
  /** Those who are about to wake it: they have changed the word of its process, and are still in that call. */
  private readonly waking = new Set<number>()
  /** Those who had to tell it and have ended, and may have told it nothing. The page wakes everybody when it buries them. */
  private readonly unburied = new Set<number>()

  /** It has to look: there is something for it, or it `isContinued`. */
  private isDue = false
  /** It was let go on after a stop. Then it makes its call anew, whatever there is, and what comes or goes until then changes nothing. */
  private isContinued = false
  /** For so long, and nobody has an excuse. */
  private late = 0
  /** For so long whoever has to tell it was held up. That counts too when it tells it nothing after all. */
  private doubtful = 0
  /** By whoever had to tell it. */
  private readonly unsettled = new Map<number, Look>()
  /** The time of the last note, as `idleAt` counts. */
  private now = 0

  constructor(
    private readonly rules: Rules,
    program: number,
  ) {
    this.reader = actorFor(program)
    this.bit = 1 << slotOf(program)
    this.word = wakeWordOf({ worker: this.reader - FIRST_PROGRAM })
    this.process = rowOf(slotOf(program)) + P.Wake
  }
  add(note: Note): void {
    const { actor, kind, a, b } = note
    this.passes(idleAt(note))
    if (kind === Happened.HELD) this.held.add(actor)
    if (kind === Happened.RESUMED || kind === Happened.DIED) this.held.delete(actor)
    if (actor === this.reader) this.reads(note)
    if (kind === Saw.STOPPED && 1 << a === this.bit) this.isStopped = b !== 0
    if (kind === Seen.MARK && b === IS_RETIRED && actorFor(a - 1) === this.reader) this.leaves(note)
    if (kind === Called.CHANGED && a === this.process) this.waking.add(actor)
    // When that is undone, it is on the list again.
    if (kind === Saw.WAITING && ((a ^ b) & this.bit) !== 0) {
      // Whatever it was woken for before that, the wake for this comes later.
      this.waking.delete(actor)
      this.isListed = (b & this.bit) !== 0
      if (!this.isContinued) this.tells(this.isListed ? NOBODY : actor)
      this.settles()
    }
    if (kind === N.BURIED) return this.buried(actorFor(a))
    this.settlesLook(note)
    if (kind === Happened.DIED || endsCallWith(kind)) this.waking.delete(actor)
    if (actor === this.teller && this.isTelling) this.goesOn(note)
  }
  private settlesLook({ actor, kind, a }: Note): void {
    const look = this.unsettled.get(actor)
    if (look === undefined) return
    const isExcused = kind === Happened.DIED || kind === N.TOLD || this.isOwnWake(kind, a)
    if (!isExcused && !endsCallWith(kind)) return
    this.unsettled.delete(actor)
    if (!isExcused) this.judges(look)
  }
  /**
   * The same holds for all who had to tell it earlier. Some say nothing after their last call, and the page ends their Workers long after
   * that, so their end is no excuse then.
   */
  private settlesPassed(): void {
    for (const [actor, look] of this.unsettled) {
      if (this.held.has(actor)) continue
      this.unsettled.delete(actor)
      this.judges(look)
    }
  }
  private isOwnWake(kind: number, word: number): boolean {
    if (kind === Called.CHANGED && word === this.process) return this.isGone
    return word === this.word && (kind === Called.CHANGED || kind === Saw.WOKEN)
  }
  private passes(now: number): void {
    const passed = now - this.now
    this.now = now
    // Whoever falls asleep counts as an access that takes no time.
    if (passed <= 0) return
    // It can have slept only after the end of that call.
    if (this.isTelling && !this.held.has(this.teller)) this.endsCall()
    this.settlesPassed()
    if (!this.isDue || this.isExcused) return
    if (this.isTelling) this.doubtful += passed
    else this.late += passed
  }
  private get isExcused(): boolean {
    const isHeld = this.held.has(this.reader)
    return isHeld || this.isStopped || this.waitsForLock || this.unburied.size > 0
  }
  private reads(note: Note): void {
    const { kind } = note
    // That one is said about it while it sleeps on.
    if (kind === Happened.MISSED) return
    this.waitsForLock = kind === Seen.SLEEPS
    if (kind === N.GOT || kind === N.READ_ENDS) this.endsWait(note)
    if (LEAVES.has(kind)) this.leaves(note)
  }
  private leaves(at: Pick<Note, "step">): void {
    this.endsWait(at)
    this.isGone = true
    // These need not find its Worker any more. All others still have to begin with their wake, or they have left it out.
    for (const actor of this.waking) this.unsettled.delete(actor)
  }
  /** The teller does something. */
  private goesOn({ kind, a }: Note): void {
    if (kind === Happened.DIED || kind === N.TOLD) return this.ends()
    if (kind === Called.CHANGED && a === this.word) this.hasCalled = true
    const hasTold = kind === Saw.WOKEN && a === this.word
    if (hasTold || endsCallWith(kind)) this.endsCall()
  }
  private endsCall(): void {
    this.isTelling = false
    if (!this.hasCalled) this.late += this.doubtful
    this.doubtful = 0
  }
  private ends(): void {
    this.isTelling = false
    this.doubtful = 0
    this.unburied.add(this.teller)
    this.settles()
    this.awaits()
  }
  /** It is late because of these, and not only because it goes on after a stop. */
  private get hasKeys(): boolean {
    return this.isDue && !this.isContinued
  }
  private awaits(): void {
    if (this.hasKeys && this.unburied.size > 0) this.rules.sometimes(WAKER_ENDED)
  }
  /** Whoever comes with the next keys finds it on the list, so nobody who has ended keeps them from it. */
  private settles(): void {
    if (this.isListed && !this.isDue) this.unburied.clear()
  }
  private tells(teller: number): void {
    if (teller === this.teller && this.isTelling) return
    if (this.isTelling) this.endsCall()
    this.teller = teller
    this.isTelling = teller !== NOBODY
    this.hasCalled = false
  }
  /** When the page buries `ended` it wakes everybody. That may be long before it is through with that burial. */
  private buried(ended: number): void {
    if (this.unburied.delete(ended)) return
    // Somebody else, and the reader may have been woken for that before there were keys for it.
    if (this.hasKeys && this.unburied.size > 0) this.rules.sometimes(ANOTHER_BURIED)
  }
  /** `isDue` when it has left something that it could have had. */
  waits(isDue: boolean, at: Pick<Note, "step">): void {
    if (this.isGone) return
    // Its try had begun before somebody let it go on, and has looked after that.
    if (this.isContinued) this.looks(at)
    this.isWaiting = true
    this.isDue ||= isDue
  }
  /** Whoever left it on the list has nothing to tell it: the keys were thrown away, or that is a fault of its own. */
  unlocks(actor: number): void {
    if (this.isListed && actor === this.teller && !this.isContinued) this.tells(NOBODY)
  }
  /** `actor` lets it go on after a stop, and has to wake it for that, on the list or not. */
  continues(actor: number): void {
    if (this.isGone) return
    this.isWaiting = true
    this.isDue = true
    this.isContinued = true
    this.waking.delete(actor)
    this.unburied.clear()
    this.tells(actor)
    this.hasCalled = false
  }
  /** Now there is something that it could take. */
  comes(from: number): void {
    if (!this.isWaiting || this.isContinued) return
    if (this.isListed) this.tells(from)
    if (this.teller !== from) this.rules.sometimes(BEING_TOLD)
    this.isDue = true
    this.awaits()
  }
  /** That is gone, and `actor` has thrown it away. So that one has nothing to tell it any more, unless it was late before. */
  forgets({ actor, step }: Pick<Note, "actor" | "step">): void {
    if (this.isContinued) return
    this.looksBack(step, actor)
    this.clears()
  }
  private clears(): void {
    this.isDue = false
    this.isContinued = false
    this.late = 0
    this.doubtful = 0
    this.settles()
  }
  /** The read returned or the process stopped. Neither needs a wake until another try blocks. */
  endsWait({ step }: Pick<Note, "step">): void {
    this.looksBack(step)
    this.isWaiting = false
    this.clears()
  }
  /** What was late until now stays late. A pause of whoever has to tell it counts only once that one's call has told it nothing. */
  private looksBack(step: number, by = NOBODY): void {
    if (!this.isDue) return
    const { late, doubtful, teller } = this
    const cause = this.isContinued ? NOT_CONTINUED : NOT_TOLD
    if (this.isTelling && !this.hasCalled && doubtful > 0 && teller !== by)
      this.postpones(teller, { step, late: late + doubtful, cause })
    this.judges({ step, late, cause })
  }
  private postpones(teller: number, look: Look): void {
    const before = this.unsettled.get(teller)
    if (before === undefined || before.late < look.late) this.unsettled.set(teller, look)
  }
  private looks(at: Pick<Note, "step">): void {
    this.endsWait(at)
    this.tells(NOBODY)
    this.unburied.clear()
  }
  /** It looks now. `hasSome` when it would have done that later by itself. */
  tries(note: Note, hasSome: boolean): void {
    const { hasKeys } = this
    this.looks(note)
    if (hasKeys && hasSome) this.rules.sometimes(TOLD_OF_KEYS)
  }
  private judges({ step, late, cause }: Look): void {
    this.rules.always(
      TerminalProperty.GOES_ON,
      late <= SOON,
      cause,
      `it was ${late / MICROSECONDS} milliseconds late at step ${step}`,
    )
  }
}

/** Whoever sleeps, or begins or ends something, is through with the call before that. */
function endsCallWith(kind: number): boolean {
  return kind === Called.SLEEPS || N[kind] !== undefined
}
