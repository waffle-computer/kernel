/** Looks for a shorter case that fails in the same way. */
import { withPlan } from "./cases.ts"
import { Policy } from "./control.ts"
import { type Case, type Outcome, scripted, type Switch } from "./lab.ts"
import type { ThreadSuite } from "./suite.ts"

interface Tried<Plan> {
  readonly isSame: boolean
  readonly outcome: Outcome<Plan>
}
/** Runs a case, or answers nothing once there were enough. */
export type Try<Plan> = (one: Case<Plan>) => Promise<Tried<Plan> | undefined>

const switchesOf = ({ schedule }: Case): readonly Switch[] =>
  schedule.policy === Policy.SCRIPT ? schedule.switches : []

class Search<Plan> {
  constructor(
    private readonly suite: ThreadSuite<Plan>,
    private readonly tryIt: Try<Plan>,
    public best: Case<Plan>,
  ) {}
  /** Whether anything could go. */
  async goOn(): Promise<boolean> {
    const isSmaller = await this.smallerPlan()
    const hasFewerSwitches = await this.fewerSwitches()
    return (await this.fewerFaults()) || isSmaller || hasFewerSwitches
  }
  async isShorter(one: Case<Plan>): Promise<boolean> {
    const tried = await this.tryIt(one)
    if (!tried?.isSame) return false
    this.best = one
    return true
  }
  private async anyOf(shorter: readonly Case<Plan>[]): Promise<boolean> {
    for (const one of shorter) if (await this.isShorter(one)) return true
    return false
  }
  private smallerPlan(): Promise<boolean> {
    const { suite, best } = this
    return this.anyOf(suite.smaller(best.plan).map((plan) => withPlan(suite, best, plan)))
  }
  private fewerFaults(): Promise<boolean> {
    const { best } = this
    const { pauses, deaths } = best
    const lessHeld = pauses.map((_, i): Case<Plan> => ({ ...best, pauses: pauses.toSpliced(i, 1) }))
    return this.anyOf(
      lessHeld.concat(deaths.map((_, i) => ({ ...best, deaths: deaths.toSpliced(i, 1) }))),
    )
  }
  /** Leaves out all switches, then half of them, then quarters, and so on down to single ones. */
  private async fewerSwitches(): Promise<boolean> {
    let any = false
    for (let size = switchesOf(this.best).length; size > 0; size = size >> 1)
      any = (await this.without(size)) || any
    return any
  }
  /** Tries to leave out each stretch of `size` switches. */
  private async without(size: number): Promise<boolean> {
    let any = false
    for (let at = 0; at < switchesOf(this.best).length;) {
      const switches = switchesOf(this.best).toSpliced(at, size)
      if (await this.isShorter(this.withSwitches(switches))) any = true
      else at += size
    }
    return any
  }
  private withSwitches(switches: readonly Switch[]): Case<Plan> {
    const { best } = this
    return { ...best, schedule: { ...best.schedule, switches } as Case<Plan>["schedule"] }
  }
}

/** The shortest case that `tryIt` calls the same as `found`, whose run came to `outcome`. */
export async function shortest<Plan>(
  suite: ThreadSuite<Plan>,
  found: Case<Plan>,
  outcome: Outcome<Plan>,
  tryIt: Try<Plan>,
): Promise<Case<Plan>> {
  const search = new Search(suite, tryIt, found)
  // The list of switches says more than the odds they came from, and parts of it can go.
  if (!(await search.isShorter(scripted(found, outcome)))) return found
  while (await search.goOn()) {}
  return search.best
}
