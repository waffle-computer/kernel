/** The cases of `compare/` on the core in Rust, with written answers. */
import { BEGINNING, notAsWritten, readAnswers, readDigests } from "../compare/answers.ts"
import { CASES } from "../compare/cases.ts"
import { notAsBegun, notAsDigested } from "../compare/digests.ts"
import { Core } from "../core/builds.ts"
import { coreFile } from "../core/files.ts"
import { checkStores, saveReached, strayStores } from "../core/store-check.ts"
import { tellInRust } from "../hosts/written.ts"
import { openCorePage } from "../runner/core-page.ts"
import { Engine, When } from "../runner/names.ts"
import { Site } from "../runner/sites.ts"
import { MINUTE_MS, ONLY_NEW, PAGES, shareOf, shares, type Suite } from "../runner/suite.ts"
import type { TestRun } from "../runner/test-run.ts"

/** In Bun it also looks at each store of the core, see `store-check.ts`. */
async function tellHere(name: string): ReturnType<typeof tellInRust> {
  const told = await tellInRust(name, coreFile)
  const stray = Array.from(strayStores)
  strayStores.clear()
  return { ...told, bad: told.bad.concat(stray) }
}
async function written(run: TestRun): Promise<void> {
  const all = Array.from(CASES.keys(), (name) => ({ name }))
  const chosen = run.choose(shareOf(run, all))
  if (chosen.length === 0) return
  const [answers, digests] = await Promise.all([readAnswers(), readDigests()])
  const inPage = run.plan.engine === Engine.Bun ? undefined : await openCorePage(run)
  if (!inPage) await checkStores(Core.CHECKED)
  for (const { name } of chosen)
    await run.test(name, async () => {
      const { text, bad, lines, ways, beginnings } = await (inPage
        ? inPage({ told: name })
        : tellHere(name))
      run.log(`${name}: ${text}`)
      if (bad.length > 0) return bad.join("\n")
      if (!lines || !ways || !beginnings) return "it has told nothing"
      return notAsWritten(answers.get(name)?.lines, lines)
        .concat(notAsBegun(digests.get(BEGINNING), beginnings))
        .concat(notAsDigested(digests.get(name), ways))
        .join("\n")
    })
  if (!inPage) await saveReached()
}
const suite: Suite = {
  about: "Calls whose answers are written down, on the Rust core, also stopped at each step",
  engines: [Engine.Bun, ...PAGES],
  kernels: ONLY_NEW,
  parts: shares(16),
  limitMs: 10 * MINUTE_MS,
  makesManyMemories: true,
  when: When.Night,
  site: () => Site.Core,
  run: written,
}
export default suite
