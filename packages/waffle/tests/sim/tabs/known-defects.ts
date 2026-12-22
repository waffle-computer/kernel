import type { Tab } from "./tab.ts"

/**
 * Defects that these suites found. Each function here allows for exactly one of them.
 * Delete it with its use once the defect is fixed.
 */

/**
 * After a clear that split the site's locks, a start from before it goes on with the old lock: it had
 * that lock already, or gets it once the old owner goes. If nothing it heard proves its age, the page
 * then leads beside a page from after the clear, and may keep it from the new files.
 */
export function leadsAcrossClear(tab: Tab): boolean {
  return tab.leads && tab.startedAcrossClear && tab.news.provesOld.size === 0
}

/** The same start opens files that new pages made, and takes them along when it closes them. */
export function opensAcrossClear(tab: Tab): boolean {
  return tab.startedAcrossClear
}

/**
 * A page whose runtime ended says so in its `here`, and nobody follows it. A page of another revision
 * cannot read that part and takes it for a leader.
 */
export function endedInAnotherVersion(leader: Tab, follower: Tab): boolean {
  return leader.kind.revision !== follower.kind.revision && leader.launched && !leader.leads
}
