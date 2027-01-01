/** What holds for the lock whoever uses it, from what the simulator saw. */
import { LOCK_WAITERS } from "../../../kernel/tables/store.ts"
import { Happened, type Note, type Rules } from "../threads.ts"
import { AtWork } from "./at-work.ts"
import { Owners } from "./owners.ts"
import { LockProperty } from "./properties.ts"
import { Sleepers } from "./sleepers.ts"
import { nameOf } from "./tables.ts"
import { For, MICROSECONDS, Seen } from "./watch.ts"

/** After this whoever sleeps for the lock looks by itself. */
const PARK = 50 * MICROSECONDS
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
    if (kind === Seen.UNSETTLED) this.unsettled(note)
    if (kind === Seen.LOCK) this.rules.always(LockProperty.SETTLED, true, "")
    this.sleepers.add(note)
  }
  /** Its program says that it was told to stop, and never goes on. It would not be done if that were not so. */
  leaves({ actor }: Note): void {
    this.sleepers.leaves(actor)
  }
  private sleeps({ actor, b, step }: Note): void {
    const detail = `actor ${actor} for ${b / MICROSECONDS} ms at step ${step}`
    this.rules.always(
      LockProperty.WOKEN,
      (this.owners.word & LOCK_WAITERS) !== 0,
      "somebody sleeps for the lock, and it does not say so to whoever frees it",
      detail,
    )
    this.rules.always(
      LockProperty.LIMITED,
      b <= PARK,
      "somebody sleeps for longer than planned, and whoever should wake it may be gone",
      detail,
    )
  }
  private unsettled({ actor, a, b, step }: Note): void {
    this.rules.always(
      LockProperty.SETTLED,
      false,
      "nobody has the lock, and a change is not over",
      `${nameOf(a)} is ${b} after actor ${actor} at step ${step}`,
    )
  }
  private missed(note: Note): void {
    const missed = this.sleepers.missed(note)
    // Whoever had it is gone. The page may learn of that only with its next look, and then it frees the lock and wakes somebody.
    if (missed === For.LOCK && this.owners.isGone(this.owners.holder)) return
    const detail = `actor ${note.actor} at step ${note.step}`
    this.rules.always(
      LockProperty.WOKEN,
      missed === undefined,
      "nobody said that the lock was free",
      detail,
    )
  }

  /**
   * Whether somebody still has the lock when everybody is done. In a system that was given up, it may stay with one that is gone
   * or was cut off holding it, provided it was told to stop before it won. Anybody can take the lock from there.
   */
  end(isGivenUp = false): void {
    const { holder, word, isStopped, wasCutOff } = this.owners
    const isLeft = isGivenUp && isStopped && (this.owners.isGone(holder) || wasCutOff)
    this.rules.always(
      LockProperty.FREE,
      word === 0 || isLeft,
      "somebody still has the lock at the end",
      `the word is ${word}, from actor ${holder}`,
    )
  }
}
