import { PresenceRole } from "../../../vfs/ownership/presence.ts"
import type { World } from "../simulator.ts"
import { LEADER_LOCK, WORKSPACE_LOCK } from "./presence-rules.ts"
import { Told, type Tab } from "./tab.ts"
import type { TabsSite } from "./tabs-site.ts"

export const SettleRule = {
  /** Once nothing goes wrong any more, every visible page leads or follows before long. */
  SETTLES: "tabs.settles",
  /** Leaving ends, and leaves nothing behind. */
  LEAVES_CLEAN: "tabs.leaves-nothing-behind",
} as const

/** An old page may cost a new one 5 seconds, a busy file 20, and either may come after the other. */
const SETTLE_MS = 40_000
const LOOK_MS = 250
/** What settled has to stay so for this long. */
const STAY_MS = 8_000
const LEAVE_MS = 40_000

/** Why `tab` has not settled, in words that name the kind of wait alone. */
function unsettled(site: TabsSite, tab: Tab): string | undefined {
  if (!tab.alive || !tab.visible || tab.isEnded) return undefined
  if (tab.leads) {
    const owner = site.browser.holderOf(WORKSPACE_LOCK, tab.page.name)
    if (tab.told !== Told.OWNS || owner !== tab.kernel?.actor.name)
      return "a page leads without the workspace"
    if (site.browser.holderOf(LEADER_LOCK, tab.page.name) !== tab.page.name)
      return "a page leads without the leader lock"
    return undefined
  }
  if (tab.state.role !== PresenceRole.Follower) return `a visible page is still ${tab.state.role}`
  const leader = site.tabOf(tab.state.leaderId)
  if (!leader?.alive || !leader.leads || leader.id !== tab.state.leaderId)
    return "a page follows one that does not lead"
  if (tab.kind.revision !== leader.kind.revision) return undefined
  if (tab.page.program.seen()?.leader !== leader.id) return "a follower sees nothing of its leader"
  return undefined
}

function firstProblem(site: TabsSite): string | undefined {
  for (const tab of site.live) {
    const problem = unsettled(site, tab)
    if (problem) return problem
  }
  return undefined
}

/** Who waits for whom, for the report of a page that does not settle. */
function waitChain(site: TabsSite): string {
  const { locks } = site.browser.origin
  const queues = [WORKSPACE_LOCK, LEADER_LOCK].map((name) => {
    const waiting = locks.queued(name).join(", ") || "nobody"
    return `${name} is held by ${locks.holder(name) ?? "nobody"}, and ${waiting} waits for it`
  })
  return site.live
    .map((tab) => tab.describe())
    .concat(queues)
    .join("; ")
}

/** Check that every visible page leads or follows within a bound, and goes on doing so. */
export async function settle(world: World, site: TabsSite): Promise<void> {
  let problem = firstProblem(site)
  for (let waited = 0; problem && waited < SETTLE_MS; waited += LOOK_MS) {
    await site.pause(LOOK_MS)
    problem = firstProblem(site)
  }
  world.always(SettleRule.SETTLES, !problem, problem ?? "", waitChain(site))
  await site.pause(STAY_MS)
  const later = firstProblem(site)
  world.always(SettleRule.SETTLES, !later, `later, ${later}`, waitChain(site))
}

/** Every page leaves. Nothing of its presence may stay with the browser. */
export async function leaveAll(world: World, site: TabsSite): Promise<void> {
  const tabs = site.live
  let left = 0
  for (const tab of tabs) void site.leave(tab).then(() => (left += 1))
  for (let waited = 0; left < tabs.length && waited < LEAVE_MS; waited += LOOK_MS)
    await site.pause(LOOK_MS)
  const cause = "a page never finishes leaving"
  world.always(SettleRule.LEAVES_CLEAN, left === tabs.length, cause, waitChain(site))
  await site.pause(STAY_MS)
  for (const tab of tabs) checkGone(world, site, tab)
}

function checkGone(world: World, site: TabsSite, tab: Tab): void {
  const page = tab.page as Parameters<typeof site.browser.holding>[0]
  const { ports, timers } = world.resources(page)
  const kept = [
    site.browser.holding(page) && "a lock",
    site.browser.workersOf(page).some((worker) => worker.alive) && "a Worker",
    ports > 0 && "a port",
    timers > 0 && "a timer",
  ].filter(Boolean)
  const cause = `a page that left still has ${kept.join(", ")}`
  world.always(SettleRule.LEAVES_CLEAN, kept.length === 0, cause, tab.describe())
}
