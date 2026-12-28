/** A second child can wake a parent that the first one forgot. Look as soon as exit
 * has finished, and also when a parent finally gets around to sleeping. */
import { WaitEvent, WaitFor } from "../../../kernel/core.ts"
import type { Note, Rules } from "../../threads.ts"
import { Called } from "../calls.ts"
import { CHILD, extra, type Family, INIT, N, News, PARENT, Saw } from "./plan.ts"
import { FamilyProperty as Rule, Order } from "./properties.ts"

export class Sleeps {
  private initWaitsForAny = false
  private readonly waiting = new Map<number, readonly number[]>()
  private readonly sleeping = new Set<number>()
  private readonly gone = new Set<number>()
  constructor(
    private readonly rules: Rules,
    private readonly plan: Family,
  ) {}

  waits(ask: Note, eligible: readonly number[]): void {
    if (ask.d !== WaitEvent.Ended) return
    this.waiting.set(ask.actor, eligible)
    if (ask.actor === INIT) this.initWaitsForAny = ask.a === WaitFor.Any
  }
  add({ kind, actor, a, step }: Note): void {
    switch (kind) {
      case N.ENDS:
        if (
          actor === CHILD &&
          this.initWaitsForAny &&
          this.sleeping.has(INIT) &&
          this.gone.has(extra(this.plan))
        )
          this.rules.sometimes(Order.INHERITED)
        return
      case N.ASKS:
        if (actor === INIT) this.initWaitsForAny = false
        this.waiting.delete(actor)
        return
      case Saw.WOKE:
        this.sleeping.delete(a)
        return
      case Called.SLEEPS:
        this.sleeping.add(actor)
        break
      case N.GONE:
        this.gone.add(actor)
        break
      case N.BURIED:
        this.gone.add(CHILD)
        break
      default:
        return
    }
    for (const who of this.sleeping) {
      const eligible = this.waiting.get(who)
      if (!eligible) continue
      const ignores = who === PARENT && this.plan.news === News.IGNORE
      const over = (child: number) => this.gone.has(child)
      const due = ignores ? eligible.every(over) : eligible.some(over)
      this.rules.always(
        Rule.WAIT,
        !due,
        "a parent slept on after an exit",
        `actor ${who} at step ${step}`,
      )
    }
  }
}
