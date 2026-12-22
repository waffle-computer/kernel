import { join } from "node:path"
import { buildProgram, Engine, fc, TICKS_PER_MS, type Suite, type World } from "../simulator.ts"
import type * as kernelProgram from "./light-kernel-program.ts"
import type * as pageProgram from "./page-program.ts"
import { LEADER_LOCK, PresenceRule, PresenceWitness, WORKSPACE_LOCK } from "./presence-rules.ts"
import { leaveAll, settle, SettleRule } from "./settling.ts"
import {
  Act,
  calmDown,
  kindsOf,
  perform,
  stepFields,
  tabInputs,
  type Step,
  type TabInput,
} from "./tab-acts.ts"
import { LED_MARK, TabsSite, type TabPrograms } from "./tabs-site.ts"

const PAGE = join(import.meta.dir, "page-program.ts")
const KERNEL = join(import.meta.dir, "light-kernel-program.ts")
const OWNERSHIP = join(import.meta.dir, "..", "..", "..", "vfs", "ownership")
const PRESENCE = join(OWNERSHIP, "presence.ts")
const LIFECYCLE = join(OWNERSHIP, "page-lifecycle.ts")

const TabsWitness = {
  /** A page on the screen waits for the workspace while the page that has it is suspended. */
  BEHIND_SUSPENDED: "tabs.visible-page-waits-behind-a-suspended-leader",
} as const

/** Longer than the longest stall. */
const UNHEARD_FOR_MS = 8_000

const acts = fc.oneof(
  { weight: 3, arbitrary: fc.constantFrom(Act.OPEN, Act.CLOSE) },
  { weight: 5, arbitrary: fc.constantFrom(Act.HIDE, Act.SUSPEND, Act.STASH) },
  { weight: 4, arbitrary: fc.constant(Act.SWITCH) },
  { weight: 6, arbitrary: fc.constant(Act.SHOW) },
  { weight: 3, arbitrary: fc.constantFrom(Act.STALL, Act.FOCUS, Act.REFUSE) },
  { weight: 2, arbitrary: fc.constantFrom(Act.LEAVE, Act.JOIN, Act.CRASH_KERNEL) },
  { weight: 3, arbitrary: fc.constantFrom(Act.CLEAR, Act.CLEAR_UNHEARD) },
)
const step: fc.Arbitrary<Step> = fc.record(stepFields(acts))

interface TabsInput {
  readonly engine: Engine
  /** A page led the workspace before. */
  readonly led: boolean
  readonly tabs: readonly TabInput[]
  readonly steps: readonly Step[]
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
    tabs: tabInputs,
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
    {
      name: "goes-on-although-it-is-old",
      file: PRESENCE,
      find: "if (this.intactLeaders.has(leaderId)) this.endOutdated()",
      replace: "if (this.intactLeaders.has(leaderId)) return",
      caughtBy: PresenceRule.OLD_GIVES_UP,
    },
    {
      // The mark that a page led may come from one that opened after a clear.
      name: "trusts-the-mark-of-another-page",
      file: LIFECYCLE,
      find: "    const open = Array.from(this.participants.keys()).filter((each) => !each.starting())",
      replace: `    if (localStorage.getItem("${LED_MARK}") !== null) return true
    const open = Array.from(this.participants.keys()).filter((each) => !each.starting())`,
      caughtBy: SettleRule.ONE_LEADER,
    },
  ],
  async prepare(mutant) {
    const page = await buildProgram<typeof pageProgram>(PAGE, mutant)
    const kernel = await buildProgram<typeof kernelProgram>(KERNEL)
    const programs: TabPrograms = { page, kernel }
    return {
      fingerprint: `${page.fingerprint}+${kernel.fingerprint}`,
      async run(world, input) {
        const site = new TabsSite(world, programs, input)
        const kinds = kindsOf(input.tabs)
        for (const [index, kind] of kinds.entries()) site.open(kind, input.tabs[index]!.visible)
        for (const each of input.steps) {
          await site.pause(each.waitMs)
          perform(site, kinds, each)
          // The new page has the workspace by the time that the old one is back.
          if (each.act === Act.CLEAR_UNHEARD) await site.pause(UNHEARD_FOR_MS)
          if (waitsBehindSuspended(site)) world.sometimes(TabsWitness.BEHIND_SUSPENDED)
        }
        calmDown(world, site, kinds)
        await settle(world, site)
        await loseLeader(world, site)
        await leaveAll(world, site)
      },
    }
  },
}
