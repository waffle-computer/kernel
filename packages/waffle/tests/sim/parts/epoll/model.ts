/** What an epoll tells, by what its manual page says. */
import { Ctl } from "../../../kernel/core.ts"
import { type EpollPlan, newNumber, oldNumber, Trigger, WATCHES } from "./plan.ts"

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
  hear(): readonly number[] {
    if (!this.hasBytes) return []
    const due = this.watches.filter((watch) => watch !== undefined && watch.isDue) as Watch[]
    for (const watch of due) watch.isDue = watch.trigger === Trigger.LEVEL
    return due.map(({ number }) => number)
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
 * write. Nothing when there was no news at that time, or when there was some before: whoever waits hears of the first.
 */
export function hearings(
  plan: EpollPlan,
  isChanged: boolean,
  when: When,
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
  const first = model.hear()
  if (first.length === 0) return undefined
  if (isEarly) changeIt()
  if (when !== When.AFTER_THE_WRITE) model.write()
  const [now, again] = [model.hear(), model.hear()]
  model.write()
  return [first, now, again, model.hear()]
}
