/** What must hold when Workers are ended, from what everybody said, what the simulator saw and what is left in the tables. */
import { LAST_LOCK_MS } from "../../../../kernel/page/own/last-lock.ts"
import { IS_RETIRED } from "../../../../kernel/tables/store.ts"
import { Happened, type Note, type Rules } from "../../threads.ts"
import { NOBODY } from "../owners.ts"
import { LockProperty } from "../properties.ts"
import { LockRules } from "../rules.ts"
import { MICROSECONDS, Seen } from "../watch.ts"
import { diskActor, type LivesPlan, N, PAGE } from "./plan.ts"

export const LivesProperty = {
  /** Only a Worker that the page ends is told to stop, and only that one stops. If it asks, it does nothing more. */
  STOPPED: "lives.stopped",
  /** Nothing is left of an ended Worker or a broken call: no note of a change, no mark, no names that readers wait for, no handle. */
  CLEARED: "lives.cleared",
  /**
   * The page gets the lock when it gives up the system, at the latest once the browser has ended the Workers. It gets it before that,
   * unless those who have it, or the page itself, stand still for most of the first wait. From then on no Worker changes anything.
   */
  GIVEN_UP: "lives.given-up",
  /** The kernel's own check of all its tables finds nothing. */
  TABLES: "lives.tables",
} as const
export const LivesMoment = {
  /** The page undid a change that an ended Worker had left half done. */
  UNDONE: "lives.undone",
  /** A Worker heard that it was told to stop. */
  HEARD: "lives.heard",
  /** It heard that when it wanted to free the files that its last change had closed. */
  HEARD_FREEING: "lives.heard-freeing",
  /** It was ended before it had begun. */
  REFUSED: "lives.refused",
  /** A call broke down in the middle of a change, and its Worker gave the lock back. */
  BROKEN_INSIDE: "lives.broken-inside",
  /** So did what tidies up after it, and the next change of the same Worker did that. */
  BROKEN_TWICE: "lives.broken-twice",
  /** The page threw in the middle of a change. */
  THREW_INSIDE: "lives.threw-inside",
  /** The disk Worker was gone in the middle of a change. */
  DISK_INSIDE: "lives.disk-gone-inside",
} as const

/**
 * A call broke down with the lock, which its Worker had won after it was told to stop. Hardly any seed comes to that, so only a list
 * of orders has to.
 */
export const BROKEN_AFTER_STOP = "lives.broken-after-stop"
/**
 * The browser ended a Worker in the middle of a change, and what tidies up there gave the lock back. That is about one seed in 150, so
 * a list has to come to it too.
 */
export const ENDED_INSIDE = "lives.ended-inside"
/** A Worker said that it was told to stop, and had a lock that it leaves to the page. Hardly any seed comes to that either. */
export const LEFT_TO_PAGE = "lives.left-to-page"

/** The page got the lock only when it had asked the browser to end every Worker. That is about one seed in 40,000. */
export const GOT_LATE = "lives.got-late"

/** The page had given up the system, and needed such a lock no more. The Worker had come to its own end, and nobody took the lock. */
export const LEFT_FOR_GOOD = "lives.left-for-good"

/** A handle that a call has made only for itself, and the number of its Worker. */
export interface Kept {
  readonly handle: number
  readonly worker: number
}
export interface Left {
  readonly plan: LivesPlan
  readonly pair: readonly [number, number]
  /** Entries in the undo log. */
  readonly noted: number
  /** `Head.NAMES`. */
  readonly names: number
  /** Those that are still open. */
  kept(): readonly Kept[]
  /** A call that breaks down after its change doesn't say which handle it has opened, and only the end of its Worker closes that one. */
  readonly losesHandles: boolean
  audit(): readonly string[]
}

class Story {
  readonly lock: LockRules
  /** Who is in the middle of a change, and who was gone there. */
  private inside = NOBODY
  private readonly half = new Set<number>()
  /** Who broke down in the middle of a change and has not given the lock back since. */
  private readonly broken = new Set<number>()
  /** Those of them for whom the first try to tidy up broke down as well. */
  private readonly brokenAgain = new Set<number>()
  /** Whose code was cut off by its end, and only tidies up. */
  private readonly tidying = new Set<number>()
  /** Who has asked whether it was told to stop, and was. */
  private readonly askedInVain = new Set<number>()
  /** Whose call broke down, and what tidies up after it has not come to its end since. */
  readonly untidy = new Set<number>()
  /** Who has opened each handle last. */
  readonly openers = new Map<number, number>()
  /** Which one each Worker has opened last. */
  private readonly lastOpened = new Map<number, number>()
  /** Those that a call may have opened that broke down before it could say so. */
  readonly lost = new Set<number>()
  /** Whose last change has closed files. */
  private readonly freeing = new Set<number>()
  changes = 0
  /** The page wants to give up the system. */
  givesUp = false
  /** It has told every Worker to stop. */
  isGivenUp = false
  /** It has waited for the lock in vain, and waits once more. */
  private waitsAgain = false
  /** For how long those who had the lock, and the page itself, stood still in the first wait. */
  private stoodStill = 0
  /** Numbers of Workers that the page is ending, as in the lock. */
  private readonly ending = new Set<number>()
  private readonly ended = new Set<number>()
  /** Those that are told to stop. */
  readonly told = new Set<number>()

  constructor(
    private readonly rules: Rules,
    private readonly disk: number,
  ) {
    this.lock = new LockRules(rules, PAGE)
  }
  /** A stopped Worker can take the lock once more before it hears. Its second release must not hide a missing wake on the first. */
  private readonly owesWake = new Set<number>()
  private checkRelease({ kind, actor, b, step }: Note): void {
    if (kind === N.NOTIFIES || kind === Happened.DIED || kind === Happened.CUT_OFF) {
      this.owesWake.delete(actor)
      return
    }
    if (kind !== Seen.LOCK) return
    if (this.owesWake.has(actor))
      this.rules.always(
        LockProperty.WOKEN,
        false,
        "a stopped Worker released the lock and took it again without waking a waiter",
        `actor ${actor} at step ${step}`,
      )
    if (b === 0 && this.lock.owners.isStopped) this.owesWake.add(actor)
  }
  add(note: Note): void {
    const { kind, a, b, d } = note
    this.checkRelease(note)
    if (kind === N.NOTIFIES) return
    if (kind === N.STOPPED) this.lock.leaves(note)
    // It does nothing with the lock. If it was woken for it, nobody else has heard yet that this is free.
    else if (kind !== N.HEARS) this.lock.add(note)
    switch (kind) {
      case Happened.DIED:
        return void (this.inside === note.actor && this.half.add(note.actor))
      case Happened.HELD:
        return this.standStill(note)
      case Happened.CUT_OFF:
        return this.breakDown(note)
      case N.THROWS:
        return void (this.inside === note.actor && this.broken.add(note.actor))
      case Seen.LOCK:
        return this.mend(note)
      case N.STORED:
        return this.stored(note)
      case N.ASKS:
        return void (this.told.has(a) && this.askedInVain.add(note.actor))
      case N.TIDIED:
        return this.tidyUp(note)
      // The page opens none.
      case N.OPENS:
        return void (note.actor !== PAGE && this.open(note.actor, a))
      case N.ENTER:
        this.freeing.delete(note.actor)
        return this.enter(note)
      case N.FREES:
        return void this.freeing.add(note.actor)
      case N.DONE:
        return this.leave(note)
      case N.HEARS:
        return this.hear(note)
      case N.STOPPED:
      case N.REFUSED:
        return this.stop(note)
      case N.ENDS:
        this.ended.add(a)
        return void this.ending.add(b + 1)
      case N.FREED:
        if (d > 0 && this.half.has(a)) this.rules.sometimes(LivesMoment.UNDONE)
        this.ending.delete(b + 1)
        this.untidy.delete(a)
        // The page has closed whatever that Worker had open.
        for (const handle of this.lost) if (this.openers.get(handle) === a) this.lost.delete(handle)
        return this.lock.sleepers.forget(a)
      case N.DISK_LOST:
        return this.lock.sleepers.forget(a)
      case N.GIVES_UP:
        return void (this.givesUp = true)
      case N.WAITS_AGAIN:
        return this.waitAgain(note)
      case N.GIVEN_UP:
        if (this.waitsAgain) this.rules.sometimes(GOT_LATE)
        return void (this.isGivenUp = true)
      case Seen.MARK:
        return this.mark(note)
    }
  }
  private tidyUp({ actor, step }: Note): void {
    this.untidy.delete(actor)
    this.rules.always(
      LockProperty.FREE,
      this.lock.owners.holder !== actor,
      "a call broke down, and its Worker still has the lock",
      `actor ${actor} at step ${step}`,
    )
    this.rules.always(
      LivesProperty.STOPPED,
      !this.askedInVain.has(actor),
      "somebody asked whether it has to stop, and tidied up although it has to",
      `actor ${actor} at step ${step}`,
    )
  }
  private open(actor: number, handle: number): void {
    this.openers.set(handle, actor)
    this.lastOpened.set(actor, handle)
    this.lost.delete(handle)
  }
  private standStill({ actor, a: microseconds }: Note): void {
    const isFirstWait = this.givesUp && !this.isGivenUp && !this.waitsAgain
    const isInTheWay = actor === PAGE || actor === this.lock.owners.holder
    if (isFirstWait && isInTheWay) this.stoodStill += microseconds
  }
  /**
   * The page looks for the lock from time to time, and nobody makes room for it. So it may miss the lock each time when it looks only
   * a few times, or when others are stopped again and again just while they have the lock.
   */
  private waitAgain({ step }: Note): void {
    this.waitsAgain = true
    this.rules.always(
      LivesProperty.GIVEN_UP,
      this.stoodStill > (LAST_LOCK_MS * MICROSECONDS) / 2,
      "the page ends the first wait for the lock, and nobody was in its way for long",
      `for ${this.stoodStill / MICROSECONDS} ms at step ${step}`,
    )
  }
  /** A call was cut off, or `a` is 1 and its Worker was ended. */
  private breakDown({ actor, a }: Note): void {
    this.untidy.add(actor)
    const handle = this.lastOpened.get(actor)
    if (handle !== undefined && this.openers.get(handle) === actor) this.lost.add(handle)
    const isEnded = a === 1
    if (isEnded) this.tidying.add(actor)
    const { holder, isStopped } = this.lock.owners
    if (holder === actor && isStopped && !isEnded) this.rules.sometimes(BROKEN_AFTER_STOP)
    if (this.broken.has(actor)) this.brokenAgain.add(actor)
    if (this.inside === actor) this.broken.add(actor)
  }
  /**
   * Nobody is at work beside the one that has the lock, whether it knows that the lock was taken from it or not. From one that was
   * told to stop anybody may take it, so that one is not at work either.
   */
  private stored({ actor, a: address, step }: Note): void {
    const { holder, isStopped } = this.lock.owners
    this.rules.always(
      LockProperty.ALONE,
      holder === actor && !isStopped,
      holder === actor
        ? "somebody changed the tables with a lock that others may take"
        : "somebody changed the tables without the lock",
      `actor ${actor} changed word ${address} at step ${step}, and ${holder} had the lock`,
    )
  }
  /** Whoever comes next sees whether the change was undone. */
  private mend({ actor, b: now }: Note): void {
    if (now !== 0 || !this.broken.delete(actor)) return
    this.inside = NOBODY
    this.rules.sometimes(this.whatMended(actor))
    this.brokenAgain.delete(actor)
  }
  private whatMended(actor: number): string {
    if (actor === PAGE) return LivesMoment.THREW_INSIDE
    if (this.tidying.has(actor)) return ENDED_INSIDE
    // Before its next change the core in Rust gives this lock back, and takes it anew. The one in TypeScript keeps it.
    return this.brokenAgain.has(actor) ? LivesMoment.BROKEN_TWICE : LivesMoment.BROKEN_INSIDE
  }
  private enter({ actor, a: first, b: second, step }: Note): void {
    const { rules, lock, inside } = this
    const isOwn = inside === actor && this.broken.delete(actor)
    if (isOwn) rules.sometimes(LivesMoment.BROKEN_TWICE)
    this.brokenAgain.delete(actor)
    const isAlone = inside === NOBODY || isOwn || lock.owners.isGone(inside)
    rules.always(
      LockProperty.ALONE,
      isAlone,
      "somebody came in while another one was in the middle of a change",
      `actor ${actor} at step ${step}, and ${inside}`,
    )
    rules.always(
      LockProperty.WHOLE,
      first === second,
      "somebody saw a change that was half done",
      `actor ${actor} saw ${first} and ${second} at step ${step}`,
    )
    // The disk Worker still has to save, and the page has told only Workers.
    if (this.isGivenUp && actor !== this.disk && actor !== PAGE)
      rules.always(
        LivesProperty.GIVEN_UP,
        false,
        "a Worker changes something after the page has given up the system",
        `actor ${actor} at step ${step}`,
      )
    if (inside === this.disk && inside !== NOBODY) rules.sometimes(LivesMoment.DISK_INSIDE)
    this.inside = actor
  }
  private leave({ actor, step }: Note): void {
    this.rules.always(
      LockProperty.ALONE,
      this.inside === actor,
      "somebody came in before a change was done",
      `actor ${actor} was done at step ${step}, and ${this.inside} was inside`,
    )
    this.inside = NOBODY
    if (actor !== this.disk) this.changes++
  }
  /** Everybody is done. */
  end(): void {
    const { rules, lock, isGivenUp } = this
    const { holder, isStopped, wasCutOff } = lock.owners
    if (isGivenUp && isStopped && wasCutOff && !lock.owners.isGone(holder))
      rules.sometimes(LEFT_FOR_GOOD)
    lock.end(isGivenUp)
    if (this.owesWake.size > 0)
      rules.always(
        LockProperty.WOKEN,
        false,
        "the lock was released for a stopped Worker without a wake",
        Array.from(this.owesWake).join(", "),
      )
  }
  private mark({ a: number, b: now, step }: Note): void {
    if (now !== IS_RETIRED) return void this.told.delete(number)
    this.told.add(number)
    this.rules.always(
      LivesProperty.STOPPED,
      this.givesUp || this.ending.has(number),
      "a Worker was told to stop that nobody wanted to end",
      `number ${number} in the lock at step ${step}`,
    )
  }
  /**
   * It has given the lock back by then. This can't wait until the Worker says so itself: another of its calls may win the lock in
   * between and be cut off there, and leave it to the page.
   */
  private hear({ actor, step }: Note): void {
    this.rules.always(
      LockProperty.FREE,
      this.lock.owners.holder !== actor,
      "a call heard that its Worker has to stop, and still has the lock",
      `actor ${actor} at step ${step}`,
    )
  }
  private stop({ actor, kind, step }: Note): void {
    const { rules, lock } = this
    rules.sometimes(kind === N.STOPPED ? LivesMoment.HEARD : LivesMoment.REFUSED)
    if (this.freeing.has(actor)) rules.sometimes(LivesMoment.HEARD_FREEING)
    rules.always(
      LivesProperty.STOPPED,
      this.givesUp || this.ended.has(actor),
      "a Worker was turned away that nobody had ended",
      `actor ${actor} at step ${step}`,
    )
    const hasLock = lock.owners.holder === actor
    if (hasLock) rules.sometimes(LEFT_TO_PAGE)
    rules.always(
      LockProperty.FREE,
      !hasLock || lock.owners.wasCutOff,
      "somebody was told to stop, and has a lock with which no call was cut off",
      `actor ${actor} at step ${step}`,
    )
  }
}

export function check(rules: Rules, notes: readonly Note[], left: Left): void {
  const { plan, pair, noted, names, kept, losesHandles, audit } = left
  const story = new Story(rules, plan.disk ? diskActor(plan) : NOBODY)
  for (const note of notes) story.add(note)
  const { changes, givesUp, isGivenUp, told, untidy, lost, openers, lock } = story
  const [first, second] = pair
  if (givesUp)
    rules.always(
      LivesProperty.GIVEN_UP,
      isGivenUp,
      "the page gives up the system and never gets the lock",
      `the word is ${lock.owners.word}, from actor ${lock.owners.holder}`,
    )
  story.end()
  rules.always(
    LockProperty.WHOLE,
    first === changes && second === changes,
    "a change was lost",
    `${changes} changes left ${first} and ${second}`,
  )
  rules.always(LivesProperty.CLEARED, noted === 0, "words are still in the undo log", `${noted}`)
  const isOpen = (names & 1) === 0
  rules.always(LivesProperty.CLEARED, isOpen, "readers wait for a change that is over", `${names}`)
  // Nobody gets a number of a system that was given up, and the page may have stopped in the middle of an ended Worker's rows.
  if (isGivenUp) return
  const marks = Array.from(told).join(", ")
  rules.always(
    LivesProperty.CLEARED,
    marks === "",
    "a number is free, and its next Worker would be told to stop",
    marks,
  )
  // The next broken call of the same Worker would close it, or the page once the Worker is gone. That excuses nobody who had its
  // number before.
  const isExcused = (handle: number): boolean =>
    untidy.has(openers.get(handle)!) || (losesHandles && lost.has(handle))
  const open = kept().filter(({ handle }) => !isExcused(handle))
  rules.always(
    LivesProperty.CLEARED,
    open.length === 0,
    "a handle is still open that a call had for itself",
    `of ${open.map(({ handle, worker }) => `Worker ${worker}, opened by actor ${openers.get(handle)}`).join(" and ")}`,
  )
  const [wrong] = audit()
  rules.always(LivesProperty.TABLES, wrong === undefined, "the tables do not fit together", wrong)
}
