import { join } from "node:path"
import { StorageParkPolicy } from "../../../vfs/ownership/page-lifecycle.ts"
import { PRESENCE_REVISION } from "../../../vfs/ownership/presence-protocol.ts"
import { buildProgram, Engine, fc, TICKS_PER_MS, type Suite, type World } from "../simulator.ts"
import type * as kernelProgram from "./light-kernel-program.ts"
import type * as pageProgram from "./page-program.ts"
import { LEADER_LOCK, PresenceRule, PresenceWitness, WORKSPACE_LOCK } from "./presence-rules.ts"
import { leaveAll, settle, SettleRule } from "./settling.ts"
import type { Tab, TabKind } from "./tab.ts"
import { TabsSite, type TabPrograms } from "./tabs-site.ts"

const PAGE = join(import.meta.dir, "page-program.ts")
const KERNEL = join(import.meta.dir, "light-kernel-program.ts")
const PRESENCE = join(import.meta.dir, "..", "..", "..", "vfs", "ownership", "presence.ts")

const TabsWitness = {
  /** A page on the screen waits for the workspace while the page that has it is suspended. */
  BEHIND_SUSPENDED: "tabs.visible-page-waits-behind-a-suspended-leader",
} as const

/** What the user or the browser does to a tab. */
const Act = {
  OPEN: "open",
  CLOSE: "close",
  HIDE: "hide",
  SHOW: "show",
  /** The user goes from this tab to a new one, and the browser may suspend the old one. */
  SWITCH: "switch",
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
} as const
type Act = (typeof Act)[keyof typeof Act]

interface Step {
  readonly act: Act
  /** Which of the tabs, counted round. */
  readonly tab: number
  readonly detail: number
  readonly waitMs: number
}

interface TabInput {
  readonly visible: boolean
  readonly park: StorageParkPolicy
  readonly isNewer: boolean
}

interface TabsInput {
  readonly engine: Engine
  /** A page led the workspace before. */
  readonly led: boolean
  readonly tabs: readonly TabInput[]
  readonly steps: readonly Step[]
}

const MOST_TABS = 4
const STALLS_MS = [300, 1200, 7000]
/** Enough for a retry to help, one short of giving up, and enough to give up. */
const REFUSALS = [1, 3, 6, 7]

const acts = fc.oneof(
  { weight: 3, arbitrary: fc.constantFrom(Act.OPEN, Act.CLOSE) },
  { weight: 5, arbitrary: fc.constantFrom(Act.HIDE, Act.SUSPEND, Act.STASH) },
  { weight: 4, arbitrary: fc.constant(Act.SWITCH) },
  { weight: 6, arbitrary: fc.constant(Act.SHOW) },
  { weight: 3, arbitrary: fc.constantFrom(Act.STALL, Act.FOCUS, Act.REFUSE) },
  { weight: 2, arbitrary: fc.constantFrom(Act.LEAVE, Act.JOIN, Act.CRASH_KERNEL) },
  { weight: 1, arbitrary: fc.constant(Act.CLEAR) },
)
const step: fc.Arbitrary<Step> = fc.record({
  act: acts,
  tab: fc.nat(MOST_TABS - 1),
  detail: fc.nat(11),
  waitMs: fc.constantFrom(0, 0, 3, 200, 1100, 6000),
})
const parks = fc.constantFrom(StorageParkPolicy.Never, StorageParkPolicy.Hidden)
const tab: fc.Arbitrary<TabInput> = fc.record({
  visible: fc.oneof({ weight: 4, arbitrary: fc.constant(true) }, fc.constant(false)),
  park: parks,
  isNewer: fc.oneof({ weight: 5, arbitrary: fc.constant(false) }, fc.constant(true)),
})
const NAMES = ["a", "b", "c", "d"]

function kindOf(input: TabInput, name: string): TabKind {
  const revision = input.isNewer ? PRESENCE_REVISION + 1 : PRESENCE_REVISION
  return { name, park: input.park, revision }
}

/** Do `step` to its tab. One that makes no sense for the tab as it is does nothing. */
function perform(site: TabsSite, kinds: readonly TabKind[], { act, tab, detail }: Step): void {
  if (act === Act.CLEAR) return site.clearSiteData()
  if (act === Act.OPEN) return openAgain(site, kinds, tab, detail)
  const { live } = site
  const target = live[tab % Math.max(1, live.length)]
  if (!target) return
  if (act !== Act.SWITCH) return actOn(site, target, act, detail)
  if (target.visible) site.hide(target)
  if (detail % 2 === 0 && !target.frozen) site.suspend(target)
  openAgain(site, kinds, detail, 1)
}

function openAgain(site: TabsSite, kinds: readonly TabKind[], at: number, detail: number): void {
  if (site.live.length >= MOST_TABS) return
  site.open(kinds[at % kinds.length]!, detail % 4 !== 0)
}

function actOn(
  site: TabsSite,
  tab: Tab,
  act: Exclude<Act, typeof Act.CLEAR | typeof Act.OPEN | typeof Act.SWITCH>,
  detail: number,
): void {
  switch (act) {
    case Act.CLOSE:
      return site.close(tab)
    case Act.HIDE:
      return tab.visible ? site.hide(tab) : undefined
    case Act.SHOW:
      return site.show(tab)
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

/** Whether a page on the screen waits in line for the workspace of a suspended one. */
function waitsBehindSuspended(site: TabsSite): boolean {
  const { locks } = site.browser.origin
  const owner = site.live.find((each) => each.kernel?.actor.name === locks.holder(WORKSPACE_LOCK))
  if (!owner?.frozen) return false
  const waiting = locks.queued(WORKSPACE_LOCK).concat(locks.queued(LEADER_LOCK))
  return site.live.some(
    (each) =>
      each.visible &&
      (waiting.includes(each.page.name) || waiting.includes(each.kernel?.actor.name ?? "")),
  )
}

/** Nothing goes wrong any more. The user is back, and looks at a tab that was not there before. */
async function calmDown(world: World, site: TabsSite, kinds: readonly TabKind[]): Promise<void> {
  world.note({ phase: "calm" })
  site.calmDown()
  if (site.live.length >= MOST_TABS) site.close(site.live[0]!)
  site.open(kinds[0]!, true)
  await settle(world, site)
}

/** The page that leads goes without a word. */
async function loseLeader(world: World, site: TabsSite): Promise<void> {
  const leader = site.live.find((tab) => tab.leads)
  if (leader) site.close(leader)
  await settle(world, site)
}

/** Pages of one site that share a workspace, each with the shipped presence and a light runtime. */
export const tabsSuite: Suite<TabsInput> = {
  name: "tabs",
  input: fc.record({
    engine: fc.constantFrom(Engine.CHROMIUM, Engine.FIREFOX, Engine.WEBKIT),
    led: fc.boolean(),
    tabs: fc.array(tab, { minLength: 2, maxLength: 3 }),
    steps: fc.array(step, { minLength: 3, maxLength: 14 }),
  }),
  always: Object.values<string>(PresenceRule).concat(Object.values(SettleRule)),
  sometimes: Object.values<string>(PresenceWitness).concat(Object.values(TabsWitness)),
  delays: [0, 1, 20].map((ms) => ms * TICKS_PER_MS),
  mutants: [
    {
      name: "claims-to-lead-while-it-waits",
      file: PRESENCE,
      find: `    if (stage === RuntimeStartupStage.LockWaiting) {
      clearTimeout(attempt.suspended)`,
      replace: `    if (stage === RuntimeStartupStage.LockWaiting) {
      this.sayHere(LeaderPhase.Starting)
      clearTimeout(attempt.suspended)`,
      caughtBy: PresenceRule.ONE_LEADER,
    },
    {
      name: "answers-without-its-lock",
      file: PRESENCE,
      find: "holdsStorage(leadership) && leadership.liveness.holds",
      replace: "holdsStorage(leadership)",
      caughtBy: PresenceRule.AFTER_LOSS,
    },
    {
      name: "never-woken-follower",
      file: PRESENCE,
      find: `        held.release()
        this.leaderGone(control)`,
      replace: "        held.release()",
      caughtBy: SettleRule.SETTLES,
    },
  ],
  async prepare(mutant) {
    const page = await buildProgram<typeof pageProgram>(PAGE, mutant)
    const kernel = await buildProgram<typeof kernelProgram>(KERNEL)
    const programs: TabPrograms = { page, kernel }
    return {
      fingerprint: `${page.fingerprint}+${kernel.fingerprint}`,
      async run(world, input) {
        const site = new TabsSite(world, programs, input.engine, input.led)
        const kinds = input.tabs.map((each, index) => kindOf(each, NAMES[index]!))
        for (const [index, kind] of kinds.entries()) site.open(kind, input.tabs[index]!.visible)
        for (const each of input.steps) {
          await site.pause(each.waitMs)
          perform(site, kinds, each)
          if (waitsBehindSuspended(site)) world.sometimes(TabsWitness.BEHIND_SUSPENDED)
        }
        await calmDown(world, site, kinds)
        await loseLeader(world, site)
        await leaveAll(world, site)
      },
    }
  },
}
