/** What happens to the tabs, one step after the other. */
import { fc } from "../engine.ts"
import { Engine } from "./browser/browser.ts"
import type { Site } from "./site.ts"
import type { Tab, TabKind } from "./tab.ts"

export const Act = {
  OPEN: "open",
  CLOSE: "close",
  CRASH: "crash",
  /** Only the disk Worker is gone. */
  CRASH_DISK: "crash-disk",
  HIDE: "hide",
  SHOW: "show",
  /** Hidden and seen again, or the other way round, before the page has done anything. */
  BLINK: "blink",
  /** Somebody goes from this tab to another one, or to a new one. */
  SWITCH: "switch",
  /** Somebody changes something, looks at another tab or a new one, and is back in a moment. */
  GLANCE: "glance",
  /** Hidden just after a change, and some time later stopped. */
  SUSPEND: "suspend",
  /** The browser keeps the page for the way back. */
  KEEP: "keep",
  /** One long task keeps the page busy. */
  STALL: "stall",
  LEAVE: "leave",
  /** The site's data goes. Often somebody loads the site anew then. */
  CLEAR: "clear",
  PUBLISH: "publish",
  WRITE: "write",
} as const
export type Act = (typeof Act)[keyof typeof Act]

export interface Step {
  readonly act: Act
  /** Which of the open tabs, counted round. */
  readonly tab: number
  /** Which other tab, or how long. */
  readonly detail: number
  /** Before the next step. */
  readonly waitMs: number
}
export interface TabsInput {
  readonly engine: Engine
  readonly tabs: readonly (Omit<TabKind, "name"> & { readonly startsHidden: boolean })[]
  readonly steps: readonly Step[]
}

const MOST_TABS = 4
const GLANCES_MS = [30, 350, 350] as const
const STALLS_MS = [300, 7000, 7000] as const
const RELOAD_MS = 500
const NAMES = ["a", "b", "c", "d"] as const

const often = <T>(usual: T, other: T, weight: number): fc.Arbitrary<T> =>
  fc.oneof({ weight, arbitrary: fc.constant(usual) }, fc.constant(other))
/** People go from tab to tab far more often than anything is lost. */
const WEIGHTS: Readonly<Record<Act, number>> = {
  [Act.OPEN]: 3,
  [Act.CLOSE]: 3,
  [Act.CRASH]: 1,
  [Act.CRASH_DISK]: 1,
  [Act.HIDE]: 4,
  [Act.SHOW]: 8,
  [Act.BLINK]: 3,
  [Act.SWITCH]: 6,
  [Act.GLANCE]: 8,
  [Act.SUSPEND]: 6,
  [Act.KEEP]: 3,
  [Act.STALL]: 3,
  [Act.LEAVE]: 2,
  [Act.CLEAR]: 2,
  [Act.PUBLISH]: 3,
  [Act.WRITE]: 4,
}
const act: fc.Arbitrary<Act> = fc.oneof(
  ...Object.values(Act).map((act) => ({ weight: WEIGHTS[act], arbitrary: fc.constant(act) })),
)
const step: fc.Arbitrary<Step> = fc.record({
  act,
  tab: fc.nat(MOST_TABS - 1),
  detail: fc.nat(5),
  waitMs: fc.constantFrom(0, 0, 3, 30, 150, 600, 1500, 6000, 6000),
})
/** A Worker that is stuck needs a page that ends at one moment, and what the others do is rare enough as it is. */
const ENGINES: Readonly<Record<Engine, number>> = {
  [Engine.Chromium]: 3,
  [Engine.StuckChromium]: 1,
  [Engine.WebKit]: 3,
  [Engine.Firefox]: 3,
}
const engine: fc.Arbitrary<Engine> = fc.oneof(
  ...Object.values(Engine).map((engine) => ({
    weight: ENGINES[engine],
    arbitrary: fc.constant(engine),
  })),
)
export const tabsInput: fc.Arbitrary<TabsInput> = fc.record({
  engine,
  tabs: fc.array(
    fc.record({
      parks: often(true, false, 2),
      isNewer: often(false, true, 6),
      startsHidden: often(false, true, 4),
    }),
    { minLength: 2, maxLength: 3 },
  ),
  steps: fc.array(step, { minLength: 1, maxLength: 16 }),
})

/** Half of the time these are about a tab that somebody works in, if there is one. */
const AT_WORK: readonly Act[] = [Act.GLANCE, Act.SUSPEND]

/** A step that makes no sense for the tab as it is does nothing. What it begins can go on beside the next steps. */
export function perform(site: Site, { tabs }: TabsInput, { act, tab: at, detail }: Step): void {
  const { open } = site
  if (act === Act.CLEAR) return void clear(site, tabs, at, detail)
  if (act === Act.OPEN) return void openTab(site, tabs, at, detail === 0)
  const isAtWork = (tab: Tab): boolean => tab.isSeen && tab.kind.parks && tab.hasVolume
  const chosen = open[at % Math.max(1, open.length)]
  const isMeant = AT_WORK.includes(act) && detail >= 3
  const tab = isMeant ? (open.find(isAtWork) ?? chosen) : chosen
  if (tab) ACTS[act](site, tab, detail, tabs)
}
export function openTab(
  site: Site,
  tabs: TabsInput["tabs"],
  at: number,
  startsHidden: boolean,
): Tab | undefined {
  if (site.open.length >= MOST_TABS) return undefined
  const index = at % tabs.length
  return site.openTab({ ...tabs[index]!, name: NAMES[index]! }, startsHidden)
}

type Do = (site: Site, tab: Tab, detail: number, tabs: TabsInput["tabs"]) => unknown
const ACTS: Readonly<Record<Exclude<Act, typeof Act.CLEAR | typeof Act.OPEN>, Do>> = {
  [Act.CLOSE]: (site, tab) => site.close(tab),
  [Act.CRASH]: (site, tab) => site.crash(tab),
  [Act.CRASH_DISK]: (site, tab) => site.crashDisk(tab),
  [Act.HIDE]: (site, tab) => tab.isSeen && site.hide(tab),
  [Act.SHOW]: (site, tab) => site.show(tab),
  [Act.BLINK]: blink,
  [Act.SWITCH]: switchFrom,
  [Act.GLANCE]: glance,
  [Act.SUSPEND]: (site, tab) => (site.write(tab), site.suspend(tab)),
  [Act.KEEP]: (site, tab) => site.keep(tab),
  [Act.STALL]: (site, tab, detail) => site.stall(tab, STALLS_MS[detail % STALLS_MS.length]!),
  [Act.LEAVE]: (site, tab, detail) => site.leave(tab, detail % 2 === 1),
  [Act.PUBLISH]: (site, tab) => site.publish(tab),
  [Act.WRITE]: (site, tab) => site.write(tab),
}
async function clear(
  site: Site,
  tabs: TabsInput["tabs"],
  at: number,
  detail: number,
): Promise<void> {
  site.clear()
  if (detail < 2) return
  await site.pause(RELOAD_MS)
  openTab(site, tabs, at, false)
}
function blink(site: Site, tab: Tab): void {
  if (!tab.isSeen) {
    void site.show(tab)
    void site.hide(tab)
    return
  }
  void site.hide(tab)
  void site.show(tab)
}
/** Answers which tab somebody looks at now. */
function switchFrom(
  site: Site,
  tab: Tab,
  detail: number,
  tabs: TabsInput["tabs"],
): Tab | undefined {
  if (tab.isSeen) void site.hide(tab)
  const other = site.open[detail]
  if (!other || other === tab) return openTab(site, tabs, detail, false)
  void site.show(other)
  return other
}
async function glance(
  site: Site,
  tab: Tab,
  detail: number,
  tabs: TabsInput["tabs"],
): Promise<void> {
  site.write(tab)
  if (tab.isSeen) void site.hide(tab)
  const other = openTab(site, tabs, detail, false) ?? switchFrom(site, tab, detail, tabs)
  await site.pause(GLANCES_MS[detail % GLANCES_MS.length]!)
  // Or both are seen, side by side.
  if (detail < 3 && other?.isSeen) void site.hide(other)
  if (tab.isOpen) await site.show(tab)
}
