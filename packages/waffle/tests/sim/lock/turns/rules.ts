/** What must hold when writers step aside, from what everybody said and what the simulator saw. */
import type { Note, Rules } from "../../threads.ts"
import { NOBODY } from "../owners.ts"
import { LockProperty } from "../properties.ts"
import { LockRules } from "../rules.ts"
import { For, Seen } from "../watch.ts"
import { Asides } from "./asides.ts"
import { PageAsks } from "./page-asks.ts"
import { N, pageOf, type TurnsPlan } from "./plan.ts"
import { Moment, TurnProperty } from "./properties.ts"

class Story {
  private readonly lock: LockRules
  private readonly asks: PageAsks
  private readonly asides: Asides
  private readonly page: number
  /** Who is in the middle of a change. */
  private inside = NOBODY
  /** Whom somebody has woken for the lock, and who has not had it since. */
  private woken = 0
  private changes = 0
  /** The step of the last note. */
  private last = 0

  constructor(
    private readonly rules: Rules,
    private readonly plan: TurnsPlan,
  ) {
    this.page = pageOf(plan)
    this.lock = new LockRules(rules, this.page)
    this.asks = new PageAsks(rules, this.page, plan.calls)
    this.asides = new Asides(rules, this.lock, this.asks, {
      writers: plan.writers,
      page: this.page,
    })
  }
  add(note: Note): void {
    const { actor, kind, a, b, step } = note
    this.last = step
    this.asks.add(note)
    this.asides.add(note)
    if (kind === N.RETIRED) return this.stop(note)
    if (kind === Seen.MARK) this.tell(note)
    if (kind === N.OVER && b === 0 && this.asides.count > 0)
      this.rules.sometimes(Moment.GAVE_UP_MEANWHILE)
    this.lock.add(note)
    if (kind === N.ENTER) this.enter(note)
    if (kind === N.LEAVE) this.leave()
    if (kind === N.TORN) this.tear(note)
    if (kind === N.RECOVERED) this.recover(note)
    if (kind === N.TOLD_ALL) this.lock.sleepers.forget(a)
    if (kind === Seen.WAKES && (a as For) === For.LOCK) this.woken |= b
    if (kind === Seen.LOCK) this.woken &= ~(1 << actor)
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
    const { rules, lock, asides, inside } = this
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
    if ((this.woken & (1 << gone)) !== 0) rules.sometimes(Moment.WOKEN_AND_GONE)
    if (asides.count > 0) rules.sometimes(Moment.RECOVERED_MEANWHILE)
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
    this.asides.finish(this.last)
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
