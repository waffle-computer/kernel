/** The same calls on the TypeScript and on the Rust core. This suite and all that it needs go with the TypeScript core. */
import { CASES } from "../compare/cases.ts"
import { Core } from "../core/builds.ts"
import { coreFile } from "../core/files.ts"
import { checkStores, saveReached, strayStores } from "../core/store-check.ts"
import { compareBoth } from "../hosts/compare.ts"
import { buildCorePage, openCorePage } from "../runner/core-page.ts"
import { Engine, When } from "../runner/names.ts"
import { Site } from "../runner/sites.ts"
import { MINUTE_MS, ONLY_NEW, PAGES, shareOf, shares, type Suite } from "../runner/suite.ts"
import type { TestRun } from "../runner/test-run.ts"

/** In Bun it also looks at each store of the core, see `store-check.ts`. */
async function compareHere(name: string): ReturnType<typeof compareBoth> {
  const { text, bad } = await compareBoth(name, coreFile)
  const stray = Array.from(strayStores)
  strayStores.clear()
  return { text, bad: bad.concat(stray) }
}
async function compare(run: TestRun): Promise<void> {
  const all = Array.from(CASES.keys(), (name) => ({ name }))
  const chosen = run.choose(shareOf(run, all))
  if (chosen.length === 0) return
  const inPage = run.plan.engine === Engine.Bun ? undefined : await openCorePage(run)
  if (!inPage) await checkStores(Core.CHECKED)
  for (const { name } of chosen)
    await run.test(name, async () => {
      const { text, bad } = await (inPage ? inPage({ compared: name }) : compareHere(name))
      run.log(`${name}: ${text}`)
      return bad.join("\n")
    })
  if (!inPage) await saveReached()
}
const suite: Suite = {
  about: "The same calls on the TypeScript and the Rust core, also stopped at each step",
  engines: [Engine.Bun, ...PAGES],
  kernels: ONLY_NEW,
  parts: shares(16),
  limitMs: 5 * MINUTE_MS,
  makesManyMemories: true,
  when: When.Night,
  site: () => Site.Core,
  build: buildCorePage,
  run: compare,
}
export default suite
