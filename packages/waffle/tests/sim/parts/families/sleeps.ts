/** A second child can wake a parent that the first one forgot. Look as soon as exit
 * has finished, and also when a parent finally gets around to sleeping. */
import { WaitEvent, WaitFor } from "../../../../kernel/tables/process.ts"
import type { Note, Rules } from "../../threads.ts"
import { Called } from "../calls.ts"
import { CHILD, extra, type Family, INIT, N, News, PARENT, Saw } from "./plan.ts"
import { FamilyProperty as Rule, Order } from "./properties.ts"

export class Sleeps {
  private readonly waiting = new Map<number, { which: WaitFor; eligible: readonly number[] }>()
  private readonly sleeping = new Set<number>()
  private readonly gone = new Set<number>()
  constructor(
    private readonly rules: Rules,
    private readonly plan: Family,
  ) {}

  waits(ask: Note, eligible: readonly number[]): void {
    if (ask.d !== WaitEvent.Ended) return
    this.waiting.set(ask.actor, { which: ask.a, eligible })
  }
  add({ kind, actor, a, step }: Note): void {
    switch (kind) {
      case N.ENDS:
        if (
          actor === CHILD &&
          this.waiting.get(INIT)?.which === WaitFor.Any &&
          this.sleeping.has(INIT) &&
          this.gone.has(extra(this.plan))
        )
          this.rules.sometimes(Order.INHERITED)
        return
      case N.ASKS:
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
      const eligible = this.waiting.get(who)?.eligible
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
