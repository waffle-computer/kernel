/** What single calls cost in a page. */
import { Core } from "../core/builds.ts"
import type { Times } from "../core/costs.ts"
import { openCorePage } from "../runner/core-page.ts"
import { When } from "../runner/names.ts"
import { Site } from "../runner/sites.ts"
import { MINUTE_MS, ONLY_NEW, PAGES, type Suite } from "../runner/suite.ts"
import type { TestRun } from "../runner/test-run.ts"

/** The fastest of so many counts. */
const TURNS = 3

function tableOf(seen: readonly Times[]): string {
  const fastest = (name: string): number => Math.min(...seen.map((times) => times[name]!))
  return ["| call | ns |", "| --- | ---: |"]
    .concat(Object.keys(seen[0]!).map((name) => `| ${name} | ${fastest(name).toFixed(1)} |`))
    .join("\n")
}
async function costs(run: TestRun): Promise<void> {
  const inPage = await openCorePage(run)
  const timed = async (): Promise<Times> => {
    const { text, bad } = await inPage({ timed: Core.RUST })
    if (bad.length > 0) throw new Error(bad.join("\n"))
    return JSON.parse(text) as Times
  }
  await run.test("single calls", async () => {
    const seen: Times[] = []
    for (let turn = 0; turn < TURNS; turn++) seen.push(await timed())
    run.note(`\n${tableOf(seen)}`)
    return undefined
  })
}
const suite: Suite = {
  about: "What single calls cost",
  engines: PAGES,
  kernels: ONLY_NEW,
  parts: ["all"],
  limitMs: 5 * MINUTE_MS,
  when: When.Night,
  isHidden: true,
  site: () => Site.Core,
  run: costs,
}
export default suite
