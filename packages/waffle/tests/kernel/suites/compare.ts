/** The same calls on the TypeScript and on the Rust core. This suite and all that it needs go with the TypeScript core. */
import { join } from "node:path"
import { copyCore, coreFile } from "../../../../../lab/core-rust/files.ts"
import { CASES } from "../compare/cases.ts"
import type { Compared } from "../compare/compare.ts"
import { compareBoth } from "../hosts/compare.ts"
import type { CompareAnswer } from "../hosts/compare-worker.ts"
import { Engine, When } from "../runner/names.ts"
import { TestPage } from "../runner/page.ts"
import { planned } from "../runner/plan.ts"
import { Site } from "../runner/sites.ts"
import { MINUTE_MS, ONLY_NEW, PAGES, shareOf, shares, type Suite } from "../runner/suite.ts"
import type { TestRun } from "../runner/test-run.ts"

/** The page has one function for everything. */
const GLOBAL = "compare"

async function inPage(run: TestRun): Promise<(name: string) => Promise<Compared>> {
  const page = await TestPage.open(run, Site.Compare, { ready: GLOBAL })
  return async (wanted) => {
    const work = ([global, name]: [string, string]) =>
      (globalThis as unknown as Record<string, (name: string) => Promise<CompareAnswer>>)[global]!(
        name,
      )
    const answer = await page.evaluate(work as (argument: never) => Promise<CompareAnswer>, [
      GLOBAL,
      wanted,
    ])
    if ("error" in answer) throw new Error(answer.error)
    return answer
  }
}
async function compare(run: TestRun): Promise<void> {
  const all = Array.from(CASES.keys(), (name) => ({ name }))
  const chosen = run.choose(shareOf(run, all))
  if (chosen.length === 0) return
  const isInBun = run.plan.engine === Engine.Bun
  const tried = isInBun ? (name: string) => compareBoth(name, coreFile) : await inPage(run)
  for (const { name } of chosen)
    await run.test(name, async () => {
      const { text, bad } = await tried(name)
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
  site: () => Site.Compare,
  build: (folder) => copyCore(join(planned.site(folder, Site.Compare), "core")),
  run: compare,
}
export default suite
