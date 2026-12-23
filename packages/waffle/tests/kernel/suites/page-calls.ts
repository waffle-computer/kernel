/** What the page can ask for, as a product asks for it. The cases stand in `../page/api/GROUP/cases.ts`. */
import { join } from "node:path"
import type { PageCases } from "../page/api/browser.ts"
import { guestOf } from "../runner/guests.ts"
import { When } from "../runner/names.ts"
import { TestPage } from "../runner/page.ts"
import { Site } from "../runner/sites.ts"
import { MINUTE_MS, ONLY_NEW, PAGES, shareOf, shares, type Suite } from "../runner/suite.ts"
import type { TestRun } from "../runner/test-run.ts"

const API = join(import.meta.dir, "../page/api")
/** The page brings this one itself, as it would a program from somewhere else. */
const TOOL = { ...guestOf(join(API, "catalog/tool.c")), isApart: true, isUnprepared: true }
const GUESTS = [TOOL]
/** The page's name for `PageCases`. */
const READY = "pageCases"
const HANG_MS = 60_000
interface InPage {
  readonly pageCases: PageCases
}

async function pageCalls(run: TestRun): Promise<void> {
  const tab = await TestPage.open(run, Site.Calls, { ready: READY })
  const names = await tab.evaluate(
    () => (globalThis as unknown as InPage).pageCases.names(),
    undefined,
  )
  const all = shareOf(
    run,
    names.map((name) => ({ name })),
  )
  for (const { name } of run.choose(all))
    await run.test(name, () => tab.evaluate(runInPage, name), {
      limitMs: HANG_MS,
      describe: () => tab.evaluate(describeInPage, undefined),
      recover: () => tab.reload(),
    })
}
// These run in the page.
const runInPage = (name: string): Promise<string | undefined> =>
  (globalThis as unknown as InPage).pageCases.run(name)
const describeInPage = (): string => (globalThis as unknown as InPage).pageCases.describe()

const suite: Suite = {
  about: "The page's own calls: commands, files, terminals and the like",
  engines: PAGES,
  kernels: ONLY_NEW,
  parts: shares(2),
  limitMs: 5 * MINUTE_MS,
  when: When.Change,
  site: () => Site.Calls,
  guests: () => GUESTS,
  run: pageCalls,
}
export default suite
