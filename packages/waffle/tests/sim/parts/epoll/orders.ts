/** Every change of an epoll, and a read of what its watches tell, with its program ended before each access that it makes, while the parent sleeps or has just heard. */
import { Ctl } from "../../../kernel/core.ts"
import { everyEndOf } from "../every-end.ts"
import { type EpollPlan, PARENT, PROGRAM, Trigger, WATCHES } from "./plan.ts"
import { EpollMoment, KEPT } from "./rules.ts"
import { epoll } from "./suite.ts"

const WHICH = Array.from({ length: WATCHES }, (_, which) => which)
const CHANGES: readonly Pick<EpollPlan, "how" | "which">[] = [
  { how: Ctl.ADD, which: WATCHES },
].concat(
  WHICH.map((which) => ({ how: Ctl.MOD, which })),
  WHICH.map((which) => ({ how: Ctl.DEL, which })),
)
/** Without news, with news that is told again and again, and with bytes of which the parent has heard. */
const NEWS: readonly Pick<EpollPlan, "old" | "hasBytes" | "isHeard">[] = [
  { old: Trigger.LEVEL, hasBytes: false, isHeard: false },
  { old: Trigger.LEVEL, hasBytes: true, isHeard: false },
  { old: Trigger.EDGE, hasBytes: true, isHeard: true },
]
const planOf = (
  change: (typeof CHANGES)[number],
  news: (typeof NEWS)[number],
  reads = false,
): EpollPlan => ({ ...change, ...news, reads, now: Trigger.EDGE, ends: true, isChecked: false })
const [plan, ...plans] = CHANGES.flatMap((change) =>
  NEWS.map((news) => planOf(change, news)),
).concat(NEWS.filter(({ hasBytes }) => hasBytes).map((news) => planOf(CHANGES[0]!, news, true)))

/** Here an undone change has to bring news back of which the parent has heard already. */
const undone = plans.find(({ how, isHeard }) => how === Ctl.MOD && isHeard)!
const reaches = [EpollMoment.UNDONE, KEPT, EpollMoment.WOKEN] as const

/** The parent goes first, so it sleeps when there is no news. */
export const epollSearches = {
  /** The first of all plans adds a watch. */
  "every-end-of-one-epoll-change": everyEndOf(epoll, {
    plans: [undone, plan!],
    mortal: PROGRAM,
    first: PARENT,
    reaches,
  }),
  "every-end-of-an-epoll-change": everyEndOf(epoll, {
    plans: [plan!, ...plans],
    mortal: PROGRAM,
    first: PARENT,
    reaches,
  }),
}
