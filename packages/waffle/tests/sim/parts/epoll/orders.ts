/**
 * Every change of an epoll, and a read of what its watches tell, with its program ended before each access that it makes, while the
 * parent sleeps or has just heard.
 */
import { Ctl } from "../../../kernel/core.ts"
import type { ThreadSuite } from "../../engine.ts"
import { everyEndOf } from "../every-end.ts"
import { type EpollPlan, PARENT, PROGRAM, Trigger, WATCHES } from "./plan.ts"
import { EpollMoment, KEPT } from "./rules.ts"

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

/** The parent has heard of all bytes and sleeps, and the change is news for it. When that is undone, it has to hear once more. */
const wakes = (change: Ctl): EpollPlan =>
  plans.find(({ how, isHeard }) => how === change && isHeard)!

/** The parent goes first, so it sleeps when there is no news. */
export const epollSearchesOf = (suite: ThreadSuite<EpollPlan>) => ({
  "every-end-of-one-epoll-change": everyEndOf(suite, {
    plans: [wakes(Ctl.MOD), wakes(Ctl.ADD)],
    mortal: PROGRAM,
    first: PARENT,
    reaches: [EpollMoment.UNDONE, KEPT, EpollMoment.WOKEN],
  }),
  "every-end-of-an-epoll-change": everyEndOf(suite, {
    plans: [plan!, ...plans],
    mortal: PROGRAM,
    first: PARENT,
    // Not every change is news for the parent.
    reaches: [EpollMoment.UNDONE, KEPT],
  }),
})
