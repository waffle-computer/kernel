import { PresenceRole } from "../../../vfs/ownership/presence.ts"
import { TICKS_PER_MS, type Tick } from "../simulator.ts"
import type { Tab } from "./tab.ts"
import type { TabsSite } from "./tabs-site.ts"

/**
 * Two defects of presence that this suite found. Each function here allows for exactly one of them.
 * Delete it with its use once the defect is fixed.
 */

/** Longer than a message takes from one page to another. */
const IN_FLIGHT = 100 * TICKS_PER_MS

/**
 * A leader may say that its storage is intact for a check from before the site's data was cleared. A
 * page that opened since hears it, and then takes itself for one from before the clear.
 */
export function heardStaleIntact(tab: Tab, tabs: readonly Tab[], clearedAt: Tick): boolean {
  if (tab.outdated) return false
  return tabs.some((other) => other.outdated && other.lastIntact + IN_FLIGHT >= clearedAt)
}

/**
 * A page that looks up the leader lock for one `here` drops the next one, if that is looked up
 * meanwhile too. It then follows a leader as it was. Whoever leads says `here` again once shown.
 * Answers whether that may help: a page that is no follower waits for something else.
 */
export function repeatHere(site: TabsSite): boolean {
  const leader = site.live.find((tab) => tab.leads)
  const isStuck = site.live.some((tab) => tab.visible && tab.state.role === PresenceRole.Follower)
  if (!leader || !isStuck) return false
  site.show(leader)
  return true
}
