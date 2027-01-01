/** What must hold when writers compete for the lock, from what everybody said and what the simulator saw. */
import { LOCK_NUMBER } from "../../../../kernel/tables/store.ts"
import type { Note, Rules } from "../../threads.ts"
import { NOBODY } from "../owners.ts"
import { LockProperty } from "../properties.ts"
import { LockRules } from "../rules.ts"
import { For, Seen } from "../watch.ts"
import { PageAsks } from "./page-asks.ts"
import { N, pageOf, type TurnsPlan } from "./plan.ts"
import { Moment, TO_WAITER, TurnProperty } from "./properties.ts"

class Story {
  private readonly lock: LockRules
  private readonly asks: PageAsks
  private readonly page: number
  /** Who is in the middle of a change. */
  private inside = NOBODY
  /** Whom somebody has woken for the lock, and who has not had it since. */
  private woken = 0
  private changes = 0
  constructor(
    private readonly rules: Rules,
    private readonly plan: TurnsPlan,
  ) {
    this.page = pageOf(plan)
    this.lock = new LockRules(rules, this.page)
    this.asks = new PageAsks(rules, this.page, plan.calls)
  }
  add(note: Note): void {
    const { actor, kind, a, b } = note
    this.asks.add(note)
    if (kind === N.RETIRED) return this.stop(note)
    if (kind === Seen.MARK) this.tell(note)
    if (kind === Seen.LOCK) this.handoff(note)
    this.lock.add(note)
    if (kind === N.ENTER) this.enter(note)
    if (kind === N.LEAVE) this.leave()
    if (kind === N.TORN) this.tear(note)
    if (kind === N.RECOVERED) this.recover(note)
    if (kind === N.TOLD_ALL) {
      this.lock.sleepers.forget(a)
      if ((this.woken & (1 << a)) !== 0) this.rules.sometimes(Moment.WOKEN_AND_GONE)
    }
    if (kind === Seen.WAKES && (a as For) === For.LOCK) this.woken |= b
    if (kind === Seen.LOCK) this.woken &= ~(1 << actor)
  }
  /** Check the previous owner before the lock rule installs the new one. */
  private handoff({ actor, b: now }: Note): void {
    const { writers } = this.plan
    const { holder, isStopped } = this.lock.owners
    if (!isStopped || holder === NOBODY || holder >= writers) return
    if (actor < writers || actor === this.page) return
    if ((now & LOCK_NUMBER) === actor + 1) this.rules.sometimes(TO_WAITER)
  }
  /** From then on others may take the lock from that one. */
  private tell({ actor, a: number, step }: Note): void {
    const { end } = this.plan
    this.rules.always(
      TurnProperty.STOPPED,
      actor === this.page && end?.isTold === true && number === end.who + 1,
      "a Worker was told to stop that nobody wanted to end",
      `number ${number} in the lock at step ${step}, by actor ${actor}`,
    )
  }
  private stop(note: Note): void {
    this.rules.always(
      TurnProperty.STOPPED,
      this.lock.owners.isMarked(note.actor + 1),
      "a Worker stopped before the page marked it",
      `actor ${note.actor} at step ${note.step}`,
    )
    this.rules.always(
      LockProperty.FREE,
      this.lock.owners.holder !== note.actor,
      "somebody was told to stop and sleeps with the lock",
      `actor ${note.actor} at step ${note.step}`,
    )
    this.lock.leaves(note)
  }

  // Changes under the lock

  private enter({ actor, step }: Note): void {
    this.rules.always(
      LockProperty.ALONE,
      this.inside === NOBODY,
      "somebody came in while another one was in the middle of a change",
      `actor ${actor} at step ${step}, and ${this.inside}`,
    )
    this.inside = actor
  }
  private leave(): void {
    this.inside = NOBODY
    this.changes++
  }
  private tear({ actor, a, b, step }: Note): void {
    const detail = `actor ${actor} saw ${a} and ${b} at step ${step}`
    this.rules.always(LockProperty.WHOLE, false, "somebody saw a change that was half done", detail)
  }
  private recover({ a: gone, b: wasHalf, step }: Note): void {
    const { rules, lock, inside } = this
    rules.always(
      LockProperty.ALONE,
      lock.owners.holder === this.page && (inside === NOBODY || inside === gone),
      "the page undid a change without the lock, or while somebody else was at work",
      `of actor ${gone} at step ${step}, and ${inside} was inside`,
    )
    rules.always(
      LockProperty.WHOLE,
      wasHalf === 0 || inside === gone,
      "the page undid a change of somebody who was not in the middle of one",
      `actor ${gone} at step ${step}`,
    )
    this.inside = NOBODY
    if (wasHalf !== 0) rules.sometimes(Moment.UNDONE)
  }

  finish([first, second]: readonly [number, number]): void {
    const { rules, changes } = this
    rules.always(
      LockProperty.WHOLE,
      first === changes && second === changes,
      "a change was lost",
      `${changes} changes left ${first} and ${second}`,
    )
    this.asks.finish()
    this.lock.end()
  }
}

export function check(
  rules: Rules,
  plan: TurnsPlan,
  notes: readonly Note[],
  pair: readonly [number, number],
): void {
  const story = new Story(rules, plan)
  for (const note of notes) story.add(note)
  story.finish(pair)
}
