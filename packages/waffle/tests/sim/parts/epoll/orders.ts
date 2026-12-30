/**
 * Every change of an epoll, and a read of what its watches tell, with its program ended before each access that it makes, while the
 * parent sleeps or has just heard. In one list the parent ends so while it is told of news.
 */
import { Ctl } from "../../../../kernel/tables/events.ts"
import type { ThreadSuite } from "../../engine.ts"
import { everyEndOf } from "../every-end.ts"
import { type EpollPlan, MOST, PARENT, PROGRAM, Trigger, WATCHES } from "./plan.ts"
import { EpollMoment, KEPT, UNHEARD } from "./rules.ts"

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
): EpollPlan => ({
  ...change,
  ...news,
  reads,
  now: Trigger.EDGE,
  most: MOST,
  ends: PROGRAM,
  isChecked: false,
})
const [plan, ...plans] = CHANGES.flatMap((change) =>
  NEWS.map((news) => planOf(change, news)),
).concat(NEWS.filter(({ hasBytes }) => hasBytes).map((news) => planOf(CHANGES[0]!, news, true)))

/** The parent has heard of all bytes and sleeps, and the change is news for it. When that is undone, it has to hear once more. */
const wakes = (change: Ctl): EpollPlan =>
  plans.find(({ how, isHeard }) => how === change && isHeard)!

/** A watch from the middle of the list. That is no news for anybody. */
const drops = plans.find(({ how, which, isHeard }) => how === Ctl.DEL && which === 1 && isHeard)!
/** The parent sleeps, and hears of a watch that tells it only once. */
const hears: EpollPlan = { ...wakes(Ctl.MOD), now: Trigger.ONESHOT, most: 1, ends: PARENT }

/** The parent goes first, so it sleeps when there is no news. */
export const epollSearchesOf = (suite: ThreadSuite<EpollPlan>) => ({
  "every-end-of-one-epoll-change": everyEndOf(suite, {
    plans: [wakes(Ctl.MOD), wakes(Ctl.ADD)],
    mortal: PROGRAM,
    first: PARENT,
    reaches: [EpollMoment.UNDONE, KEPT, EpollMoment.WOKEN],
  }),
  "every-end-of-a-dropped-watch": everyEndOf(suite, {
    plans: [drops],
    mortal: PROGRAM,
    first: PARENT,
    reaches: [EpollMoment.UNDONE, KEPT],
  }),
  "every-end-of-a-wait-for-news": everyEndOf(suite, {
    plans: [hears],
    mortal: PARENT,
    first: PARENT,
    reaches: [UNHEARD],
  }),
  "every-end-of-an-epoll-change": everyEndOf(suite, {
    plans: [plan!, ...plans],
    mortal: PROGRAM,
    first: PARENT,
    // Not every change is news for the parent.
    reaches: [EpollMoment.UNDONE, KEPT],
  }),
})
