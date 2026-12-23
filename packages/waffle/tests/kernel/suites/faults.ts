/** Faults that an earlier kernel had, each on a fresh page: helpers that fall silent, no more Workers, programs from outside. */
import { guestsApart, USUAL } from "../runner/kernel-guests.ts"
import { KernelPage } from "../runner/kernel-page.ts"
import { When } from "../runner/names.ts"
import { Site } from "../runner/sites.ts"
import { BROWSERS, MINUTE_MS, ONLY_NEW, shareOf, shares, type Suite } from "../runner/suite.ts"
import type { TestRun } from "../runner/test-run.ts"

const LIMIT_MS = 40_000

async function faults(run: TestRun): Promise<void> {
  const { CASES } = await import("../../../../../lab/faults/cases.ts")
  const chosen = run.choose(shareOf(run, CASES))
  if (chosen.length === 0) return
  const page = await KernelPage.open(run, { site: Site.Faults })
  const describe = (): Promise<string> => page.describe()
  for (const { name } of chosen) {
    const work = async (): Promise<string | undefined> => {
      await page.tab.reload()
      return (await page.call<{ error?: string }>("fault", name)).error
    }
    await run.test(name, work, { limitMs: LIMIT_MS, describe })
  }
}
const suite: Suite = {
  about: "Helpers that fall silent, no more Workers, and programs from outside",
  engines: BROWSERS,
  kernels: ONLY_NEW,
  usesNewLibrary: true,
  parts: shares(2),
  limitMs: 8 * MINUTE_MS,
  when: When.Change,
  site: () => Site.Faults,
  // This page asks for its programs itself.
  guests: () => guestsApart(...USUAL, "faults", "plain"),
  run: faults,
}
export default suite
