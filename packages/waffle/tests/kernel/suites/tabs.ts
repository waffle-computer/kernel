/** Tabs that share a workspace, see `tab-cases.ts` and `tab-loss-cases.ts`. */
import { guestsApart, USUAL } from "../runner/kernel-guests.ts"
import { Engine, type PlaywrightEngine, When } from "../runner/names.ts"
import { Site } from "../runner/sites.ts"
import { BROWSERS, MINUTE_MS, ONLY_NEW, shareOf, shares, type Suite } from "../runner/suite.ts"
import { Tabs } from "../runner/tabs.ts"
import type { TestRun } from "../runner/test-run.ts"
import { TAB_CASES } from "./tab-cases.ts"
import { TAB_LOSS_CASES } from "./tab-loss-cases.ts"

/** A case that hangs has a minute, and then needs half of one to say where. */
const LIMIT_MS = 2 * MINUTE_MS
/** Cases that need something only one engine has. */
const ONLY_IN: Readonly<Record<string, PlaywrightEngine>> = {
  "cleared while frozen": Engine.Chromium,
  "only the files deleted": Engine.Chromium,
  "network process restarted": Engine.WebKit,
}
/** Chromium 159 has the fault below, and 161 is free of it. */
const REPAIRED_CHROMIUM = 161
const HANGS_AFTER_CLEAR = "site data cleared"
/**
 * After a clear, the older Chromium nearly always answers InvalidStateError for the new tab's file, and the tab tries again
 * without end. It is not a known failure, because once in a while the case is right.
 */
function hangs(run: TestRun, name: string): boolean {
  const isOld = Number.parseInt(run.version, 10) < REPAIRED_CHROMIUM
  if (run.plan.engine !== Engine.Chromium || !isOld || name !== HANGS_AFTER_CLEAR) return false
  run.note(
    `"${name}" not run: Chromium ${run.version} mostly hangs in it, ${REPAIRED_CHROMIUM} doesn't`,
  )
  return true
}
async function tabs(run: TestRun): Promise<void> {
  const all = Object.entries({ ...TAB_CASES, ...TAB_LOSS_CASES })
    .map(([name, work], at) => ({ name, work, volume: `v${at}` }))
    .filter(({ name }) => (ONLY_IN[name] ?? run.plan.engine) === run.plan.engine)
  const chosen = run.choose(shareOf(run, all))
  if (chosen.length === 0) return
  const opened = await Tabs.open(run)
  for (const { name, work, volume } of chosen)
    if (!hangs(run, name))
      await run.test(name, () => opened.run(() => work(opened, volume)), { limitMs: LIMIT_MS })
}
const suite: Suite = {
  about: "Tabs that share a workspace, are hidden, closed and loaded again, and cleared site data",
  engines: BROWSERS,
  kernels: ONLY_NEW,
  usesNewLibrary: true,
  parts: shares(3),
  limitMs: 6 * MINUTE_MS,
  when: When.Change,
  site: () => Site.Tabs,
  // This page asks for its programs itself.
  guests: () => guestsApart(...USUAL),
  run: tabs,
}
export default suite
