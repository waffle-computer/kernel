/** The same calls on the TypeScript and on the Rust core. This suite and all that it needs go with the TypeScript core. */
import { CASES } from "../compare/cases.ts"
import { coreFile } from "../core/files.ts"
import { compareBoth } from "../hosts/compare.ts"
import { buildCorePage, openCorePage } from "../runner/core-page.ts"
import { Engine, When } from "../runner/names.ts"
import { Site } from "../runner/sites.ts"
import { MINUTE_MS, ONLY_NEW, PAGES, shareOf, shares, type Suite } from "../runner/suite.ts"
import type { TestRun } from "../runner/test-run.ts"

async function compare(run: TestRun): Promise<void> {
  const all = Array.from(CASES.keys(), (name) => ({ name }))
  const chosen = run.choose(shareOf(run, all))
  if (chosen.length === 0) return
  const inPage = run.plan.engine === Engine.Bun ? undefined : await openCorePage(run)
  for (const { name } of chosen)
    await run.test(name, async () => {
      const { text, bad } = await (inPage
        ? inPage({ compared: name })
        : compareBoth(name, coreFile))
      run.log(`${name}: ${text}`)
      return bad.join("\n")
    })
}
const suite: Suite = {
  about: "The same calls on the TypeScript and the Rust core, also stopped at each step",
  engines: [Engine.Bun, ...PAGES],
  kernels: ONLY_NEW,
  parts: shares(4),
  limitMs: 5 * MINUTE_MS,
  when: When.Night,
  site: () => Site.Core,
  build: buildCorePage,
  run: compare,
}
export default suite
