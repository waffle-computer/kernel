import { StorageParkPolicy } from "../../../vfs/ownership/page-lifecycle.ts"
import { PRESENCE_REVISION } from "../../../vfs/ownership/presence-protocol.ts"
import { fc, type World } from "../simulator.ts"
import type { Tab, TabKind } from "./tab.ts"
import type { TabsSite } from "./tabs-site.ts"

/** What the user or the browser does to a tab. */
export const Act = {
  OPEN: "open",
  CLOSE: "close",
  HIDE: "hide",
  SHOW: "show",
  /** The user goes from this tab to a new one, and the browser may suspend the old one. */
  SWITCH: "switch",
  /** The user closes the tab that leads, and goes back to one that is parked, or to this one. */
  RETURN: "return",
  /** The browser suspends the tab, after hiding it. */
  SUSPEND: "suspend",
  /** Into the back/forward cache. `SHOW` brings it back. */
  STASH: "stash",
  /** One long task keeps the page busy. */
  STALL: "stall",
  FOCUS: "focus",
  LEAVE: "leave",
  JOIN: "join",
  /** The browser turns down some of the page's next requests for the leader lock. */
  REFUSE: "refuse",
  CRASH_KERNEL: "crash-kernel",
  CLEAR: "clear",
  /** The page that leads is suspended or busy. The user clears the site's data and opens a new tab. */
  CLEAR_UNHEARD: "clear-unheard",
  /** The user goes from the page that leads to another tab, works there, closes it and comes back. */
  DETOUR: "detour",
} as const
export type Act = (typeof Act)[keyof typeof Act]

/** What is done at once. A detour takes the user some time. */
export type QuickAct = Exclude<Act, typeof Act.DETOUR>

export interface Step<A extends Act = QuickAct> {
  readonly act: A
  /** Which of the tabs, counted round. */
  readonly tab: number
  readonly detail: number
  readonly waitMs: number
}

export interface TabInput {
  readonly visible: boolean
  readonly park: StorageParkPolicy
  readonly isNewer: boolean
}

export const MOST_TABS = 4
const STALLS_MS = [300, 1200, 7000]
const LONGEST_STALL_MS = STALLS_MS.at(-1)!
/** Enough for a retry to help, one short of giving up, and enough to give up. */
const REFUSALS = [1, 3, 6, 7]

/** What happens to one tab alone. */
type TabAct = Exclude<
  QuickAct,
  typeof Act.CLEAR | typeof Act.CLEAR_UNHEARD | typeof Act.OPEN | typeof Act.SWITCH
>

/** What makes a step, with one of `acts`. */
export function stepFields<A extends Act>(acts: fc.Arbitrary<A>) {
  return {
    act: acts,
    tab: fc.nat(MOST_TABS - 1),
    detail: fc.nat(11),
    waitMs: fc.constantFrom(0, 0, 3, 200, 1100, 6000),
  }
}

const parks = fc.constantFrom(StorageParkPolicy.Never, StorageParkPolicy.Hidden)
const tab: fc.Arbitrary<TabInput> = fc.record({
  visible: fc.oneof({ weight: 4, arbitrary: fc.constant(true) }, fc.constant(false)),
  park: parks,
  isNewer: fc.oneof({ weight: 5, arbitrary: fc.constant(false) }, fc.constant(true)),
})
export const tabInputs = fc.array(tab, { minLength: 2, maxLength: 3 })
const NAMES = ["a", "b", "c"]

export function kindsOf(inputs: readonly TabInput[]): readonly TabKind[] {
  return inputs.map(({ isNewer, park }, index) => ({
    name: NAMES[index]!,
    park,
    revision: isNewer ? PRESENCE_REVISION + 1 : PRESENCE_REVISION,
  }))
}

/** Do `step` to its tab. One that makes no sense for the tab as it is does nothing. */
export function perform(
  site: TabsSite,
  kinds: readonly TabKind[],
  { act, tab, detail }: Step,
): void {
  if (act === Act.CLEAR) return site.clearSiteData()
  if (act === Act.CLEAR_UNHEARD) return clearUnheard(site, kinds, tab, detail)
  if (act === Act.OPEN) return openAgain(site, kinds, tab, detail)
  const { live } = site
  const target = live[tab % Math.max(1, live.length)]
  if (!target) return
  if (act !== Act.SWITCH) return actOn(site, target, act, detail)
  if (target.visible) site.hide(target)
  if (detail % 2 === 0 && !target.frozen) site.suspend(target)
  openAgain(site, kinds, detail, 1)
}

function clearUnheard(site: TabsSite, kinds: readonly TabKind[], at: number, detail: number): void {
  const leader = site.live.find((tab) => tab.leads)
  if (leader && detail % 2 === 0) site.stall(leader, LONGEST_STALL_MS)
  else if (leader && !leader.frozen) site.suspend(leader)
  site.clearSiteData()
  openAgain(site, kinds, at, 1)
}

function openAgain(site: TabsSite, kinds: readonly TabKind[], at: number, detail: number): void {
  if (site.live.length >= MOST_TABS) return
  site.open(kinds[at % kinds.length]!, detail % 4 !== 0)
}

function actOn(site: TabsSite, tab: Tab, act: TabAct, detail: number): void {
  switch (act) {
    case Act.CLOSE:
      return site.close(tab)
    case Act.HIDE:
      return tab.visible ? site.hide(tab) : undefined
    case Act.SHOW:
      return site.show(tab)
    case Act.RETURN:
      return goBack(site, tab)
    case Act.SUSPEND:
      return tab.frozen ? undefined : site.suspend(tab)
    case Act.STASH:
      return tab.visible ? site.stash(tab) : undefined
    case Act.STALL:
      return site.stall(tab, STALLS_MS[detail % STALLS_MS.length]!)
    case Act.FOCUS:
      return tab.visible ? site.focus(tab) : undefined
    case Act.LEAVE:
      return void site.leave(tab)
    case Act.JOIN:
      return tab.isEnded ? site.join(tab) : undefined
    case Act.REFUSE:
      return site.refuseLeaderLock(tab, REFUSALS[detail % REFUSALS.length]!)
    case Act.CRASH_KERNEL:
      return site.crashKernel(tab)
  }
}

function goBack(site: TabsSite, tab: Tab): void {
  const back = site.live.find(({ isParked }) => isParked) ?? tab
  const leader = site.live.find((other) => other.leads && other !== back)
  if (leader) site.close(leader)
  site.showSoon(back)
}

/** Nothing goes wrong any more. The user is back, and looks at a tab that was not there before. */
export function calmDown(world: World, site: TabsSite, kinds: readonly TabKind[]): void {
  world.note({ phase: "calm" })
  site.calmDown()
  if (site.live.length >= MOST_TABS) site.close(site.live[0]!)
  site.open(kinds[0]!, true)
}
