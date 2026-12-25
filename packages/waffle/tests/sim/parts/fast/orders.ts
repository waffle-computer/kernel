/**
 * In one list the page tells a Worker to stop, that one wins the lock once more with a fast call, and another one takes the lock
 * over from it. Then the first one goes on, at any point of the other one's change. In the other list a Worker ends before each
 * access of its calls.
 */
import type { Case } from "../../engine.ts"
import { isAtLock, LockOrders, type Script } from "../../lock/lock-orders.ts"
import { FROM_STOPPED } from "../../lock/properties.ts"
import { searchOf } from "../../lock/scripted.ts"
import { Seen } from "../../lock/watch.ts"
import { everyEndOf } from "../every-end.ts"
import { type FastPlan, pageOf, VICTIM } from "./plan.ts"
import { BY_ITSELF, HEARD, UNDONE } from "./rules.ts"
import { fastCalls } from "./suite.ts"

const plan: FastPlan = { isChecked: false, workers: 2, times: 2, after: 0 }
const [HEIR, PAGE] = [1, pageOf(plan)] as const
/** Then the page ends the Worker, which does nothing more for sure only after that. */
const PAGE_STEPS = 3

class TakenOver extends LockOrders<FastPlan> {
  /** The page comes when the first Worker is about to win the lock, each of the times that it does. */
  private pageComes(): readonly Script[] {
    this.look([])
    const wins = this.allTakes(VICTIM)
    return wins.flatMap(({ own }) => [[[VICTIM, own, PAGE]], this.whileAsleep(own)] as const)
  }
  /** The same, but the other one has asked for the lock while the page had it, and sleeps. Then the first one comes a step nearer. */
  private whileAsleep(wins: number): Script {
    const comes: Script = [[VICTIM, wins - 1, PAGE]]
    this.look(comes)
    const gives = this.givesBack(PAGE)!.own
    return comes.concat([
      [PAGE, gives, HEIR],
      [VICTIM, wins, PAGE],
    ])
  }
  /** The first one goes on after the page has marked it and given the lock back. */
  private goesOn(script: Script): readonly Script[] {
    this.look(script)
    const mark = this.noted(PAGE, Seen.MARK)!
    const gives = this.givesBack(PAGE, mark.step)!
    return this.accessesOf(PAGE, gives.step)
      .slice(0, PAGE_STEPS)
      .map(({ own }) => script.concat([[PAGE, own, VICTIM]]))
  }
  /** It wins the lock once more, and stops there before each of its accesses until it has given it back. */
  private stops(script: Script): readonly Script[] {
    this.look(script)
    const mark = this.noted(PAGE, Seen.MARK)!
    const won = this.takes(VICTIM, mark.step)
    if (!won) return []
    const last = this.givesBack(VICTIM, won.step)?.step ?? Infinity
    return this.accessesOf(VICTIM, won.step)
      .filter(({ step }) => step <= last)
      .map(({ own }) => script.concat([[VICTIM, own, HEIR]]))
  }
  /** The other one takes the lock over, and the first one goes on before each access of it that is about the lock, and right after. */
  private *inside(script: Script): Generator<Script> {
    this.look(script)
    const since = this.accessesOf(VICTIM).findLast(({ own }) => own < script.at(-1)![1])!.step
    const all = this.accessesOf(HEIR, since)
    const last = this.givesBack(HEIR, since)?.step ?? since
    for (const [i, access] of all.entries()) {
      if (access.step > last) return
      if (!isAtLock(access) && !(i > 0 && isAtLock(all[i - 1]!))) continue
      yield script.concat([[HEIR, access.own, VICTIM]])
    }
  }
  *all(): Generator<Case<FastPlan>> {
    const goesOn = this.pageComes().flatMap((script) => this.goesOn(script))
    for (const script of goesOn)
      for (const stops of this.stops(script))
        for (const one of this.inside(stops)) yield this.caseWith(one)
  }
}

const EACH_BY_ITSELF = Object.values(BY_ITSELF)

export const fastSearches = {
  "taken-over-in-a-fast-call": searchOf(
    fastCalls,
    [FROM_STOPPED, HEARD, ...EACH_BY_ITSELF],
    (runner) => new TakenOver(runner, fastCalls, plan, VICTIM).all(),
  ),
  "every-end-of-a-fast-call": everyEndOf(fastCalls, {
    plans: [{ ...plan, times: 1 }],
    mortal: VICTIM,
    first: VICTIM,
    reaches: [UNDONE, ...EACH_BY_ITSELF],
  }),
}
