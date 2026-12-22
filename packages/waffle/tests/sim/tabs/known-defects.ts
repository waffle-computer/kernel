import type { Tab } from "./tab.ts"

/**
 * Defects that these suites found. Each function here allows for exactly one of them.
 * Delete it with its use once the defect is fixed.
 */

/**
 * After a clear that split the site's locks, a start from before it still waits for the old lock. It
 * gets that once the old owner goes. If nothing it heard proves its age, the page then leads beside
 * a page from after the clear.
 */
export function leadsByOldLock(tab: Tab): boolean {
  return tab.leads && tab.outdated && tab.ownsSinceOutdated && tab.news.provesOld.size === 0
}
