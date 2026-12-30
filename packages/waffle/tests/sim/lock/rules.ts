/** What holds for the lock whoever uses it, from what the simulator saw. */
import { LOCK_WAITERS } from "../../../kernel/tables/store.ts"
import { Happened, type Note, type Rules } from "../threads.ts"
import { AtWork } from "./at-work.ts"
import { NOBODY, Owners } from "./owners.ts"
import { LockProperty } from "./properties.ts"
import { Sleepers } from "./sleepers.ts"
import { For, MICROSECONDS, Seen } from "./watch.ts"

/** After this whoever sleeps for the lock looks by itself. */
const PARK = 50 * MICROSECONDS
/** So long a writer waits at the most until a page that asked has had the lock. */
export const ASIDE_FOR_PAGE = 10 * MICROSECONDS

export class LockRules {
  readonly owners: Owners
  readonly sleepers = new Sleepers()
  private readonly atWork: AtWork
  constructor(
    private readonly rules: Rules,
    page: number,
  ) {
    this.owners = new Owners(rules, page)
    this.atWork = new AtWork(rules, this.owners)
  }

  add(note: Note): void {
    const { kind } = note
    this.owners.add(note)
    this.atWork.add(note)
    // Its time limit was over, and before that the scheduler had looked whether the word had changed.
    if (this.sleepers.hasSleptLong(note)) this.rules.always(LockProperty.WOKEN, true, "")
    if (kind === Seen.SLEEPS) this.sleeps(note)
    if (kind === Happened.MISSED) this.missed(note)
    this.sleepers.add(note)
  }
  /** Its program says that it was told to stop, and never goes on. It would not be done if that were not so. */
  leaves({ actor }: Note): void {
    this.sleepers.leaves(actor)
  }
  private sleeps({ actor, a, b, step }: Note): void {
    const isForLock = (a as For) === For.LOCK
    const isLimited = b <= (isForLock ? PARK : ASIDE_FOR_PAGE)
    const detail = `actor ${actor} for ${b / MICROSECONDS} ms at step ${step}`
    if (isForLock)
      this.rules.always(
        LockProperty.WOKEN,
        (this.owners.word & LOCK_WAITERS) !== 0,
        "somebody sleeps for the lock, and it does not say so to whoever frees it",
        detail,
      )
    this.rules.always(
      LockProperty.LIMITED,
      isLimited,
      "somebody sleeps for longer than planned, and whoever should wake it may be gone",
      detail,
    )
  }
  private missed(note: Note): void {
    const missed = this.sleepers.missed(note)
    // Whoever had it is gone. The page may learn of that only with its next look, and then it frees the lock and wakes somebody.
    if (missed === For.LOCK && this.owners.isGone(this.owners.holder)) return
    const what = missed === For.LOCK ? "the lock was free" : "somebody had a turn"
    const detail = `actor ${note.actor} at step ${note.step}`
    this.rules.always(LockProperty.WOKEN, missed === undefined, `nobody said that ${what}`, detail)
  }

  /**
   * Whether somebody still has the lock when everybody is done. In a system that was given up, it may stay with one that is gone
   * and was told to stop before it won: whoever wants the lock takes it from there. The same is true of `cutWithLock`, whose call
   * was cut off with this lock.
   */
  end(isGivenUp = false, cutWithLock = NOBODY): void {
    const { holder, word, isStopped } = this.owners
    const isLeft = isGivenUp && isStopped && (this.owners.isGone(holder) || holder === cutWithLock)
    this.rules.always(
      LockProperty.FREE,
      word === 0 || isLeft,
      "somebody still has the lock at the end",
      `the word is ${word}, from actor ${holder}`,
    )
  }
}
