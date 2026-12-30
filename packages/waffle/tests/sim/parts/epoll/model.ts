/** What an epoll tells, by what its manual page says. */
import { Ctl } from "../../../../kernel/tables/events.ts"
import { type EpollPlan, MOST, newNumber, oldNumber, Trigger, WATCHES } from "./plan.ts"

interface Watch {
  readonly number: number
  readonly trigger: Trigger
  /** It tells of bytes as soon as there are any. */
  isDue: boolean
}
class Model {
  private readonly watches: (Watch | undefined)[]
  constructor(private readonly plan: EpollPlan) {
    this.watches = Array.from({ length: WATCHES }, (_, which) => ({
      number: oldNumber(which),
      trigger: plan.old,
      isDue: true,
    }))
    this.hasBytes = plan.hasBytes
    if (plan.isHeard) this.hear()
  }
  private hasBytes: boolean
  change(): void {
    const { reads, how, which, now } = this.plan
    if (reads) return void (this.hasBytes = false)
    this.watches[which] =
      how === Ctl.DEL ? undefined : { number: newNumber(which), trigger: now, isDue: true }
  }
  write(): void {
    this.hasBytes = true
    for (const watch of this.watches) if (watch?.trigger === Trigger.EDGE) watch.isDue = true
  }
  get hasNews(): boolean {
    return this.hasBytes && this.watches.some((watch) => watch?.isDue)
  }
  /** Whoever asks for fewer events than there are hears some of them. `told` says which, when it can be so. */
  hear(most = MOST, told: readonly number[] = []): readonly number[] {
    if (!this.hasBytes) return []
    const due = this.watches.filter((watch) => watch !== undefined && watch.isDue) as Watch[]
    const chosen = due.filter(({ number }) => told.includes(number))
    const count = Math.min(most, due.length)
    const isRight = chosen.length === count && told.length === count
    const heard = isRight ? chosen : due.slice(0, count)
    for (const watch of heard) watch.isDue = watch.trigger === Trigger.LEVEL
    return heard.map(({ number }) => number)
  }
}

/** When the parent, which waits for news from the beginning, heard of the first. */
export enum When {
  BEFORE_THE_CHANGE = 0,
  AFTER_THE_CHANGE = 1,
  AFTER_THE_WRITE = 2,
}
export const WHENS = [When.BEFORE_THE_CHANGE, When.AFTER_THE_CHANGE, When.AFTER_THE_WRITE] as const
/**
 * What the parent hears then, and what an epoll tells afterwards: when it is asked, when it is asked again, and after one more
 * write. Nothing when there was no news at that time, or when there was some before: whoever waits hears of the first. `told` is
 * what the parent has heard.
 */
export function hearings(
  plan: EpollPlan,
  isChanged: boolean,
  when: When,
  told: readonly number[],
): readonly (readonly number[])[] | undefined {
  const model = new Model(plan)
  const changeIt = (): void => {
    if (isChanged) model.change()
  }
  const isEarly = when === When.BEFORE_THE_CHANGE
  if (!isEarly) changeIt()
  if (when === When.AFTER_THE_WRITE) {
    if (model.hasNews) return undefined
    model.write()
  }
  const first = model.hear(plan.most, told)
  if (first.length === 0) return undefined
  if (isEarly) changeIt()
  if (when !== When.AFTER_THE_WRITE) model.write()
  return [first, ...later(model)]
}
function later(model: Model): readonly (readonly number[])[] {
  const [now, again] = [model.hear(), model.hear()]
  model.write()
  return [now, again, model.hear()]
}
/**
 * The same when the parent has ended before it could say what it heard. When the page has taken its call back, nobody has heard
 * anything. Otherwise it may also have heard of one event, which is lost with it. With more than one the two cores differ: in Rust
 * the whole call is one change, and in TypeScript each event is one.
 */
export function untold(
  plan: EpollPlan,
  isChanged: boolean,
  isUndone: boolean,
): readonly (readonly (readonly number[])[])[] {
  const model = new Model(plan)
  if (isChanged) model.change()
  model.write()
  const never = [[], ...later(model)]
  if (isUndone) return [never]
  const numbers = Array.from({ length: WATCHES + 1 }, (_, which) => which).flatMap((which) => [
    oldNumber(which),
    newNumber(which),
  ])
  // The page writes only when the parent is gone.
  const lost = [When.BEFORE_THE_CHANGE, When.AFTER_THE_CHANGE].flatMap((when) =>
    numbers.flatMap((number) => {
      const heard = hearings(plan, isChanged, when, [number])
      if (!heard || !heard[0]!.includes(number)) return []
      return [[[], ...heard.slice(1)]]
    }),
  )
  return [never].concat(lost)
}
