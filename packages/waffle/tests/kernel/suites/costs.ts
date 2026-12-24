/** What single calls cost with the core in TypeScript and with the one in Rust. It goes with the TypeScript core. */
import { Core } from "../core/builds.ts"
import type { Times } from "../core/costs.ts"
import { buildCorePage, openCorePage } from "../runner/core-page.ts"
import { When } from "../runner/names.ts"
import { Site } from "../runner/sites.ts"
import { MINUTE_MS, ONLY_NEW, PAGES, type Suite } from "../runner/suite.ts"
import type { TestRun } from "../runner/test-run.ts"

/** Each version has a Worker of its own for each turn, so neither finds code that the other has shaped. */
const TURNS = 3
const VERSIONS = [Core.TYPESCRIPT, Core.RUST] as const

const fastest = (all: readonly Times[], name: string): number =>
  Math.min(...all.map((times) => times[name]!))
function tableOf(typescript: readonly Times[], rust: readonly Times[]): string {
  const lines = Object.keys(rust[0]!).map((name) => {
    const [before, after] = [fastest(typescript, name), fastest(rust, name)]
    const share = (after / before).toFixed(2)
    return `| ${name} | ${before.toFixed(1)} | ${after.toFixed(1)} | ${share} |`
  })
  return ["| ns | TypeScript | Rust | Rust by TypeScript |", "| --- | ---: | ---: | ---: |"]
    .concat(lines)
    .join("\n")
}
async function costs(run: TestRun): Promise<void> {
  const inPage = await openCorePage(run)
  const timed = async (core: Core): Promise<Times> => {
    const { text, bad } = await inPage({ timed: core })
    if (bad.length > 0) throw new Error(bad.join("\n"))
    return JSON.parse(text) as Times
  }
  await run.test("both versions", async () => {
    const seen = VERSIONS.map(() => [] as Times[])
    for (let turn = 0; turn < TURNS; turn++)
      for (const [at, core] of VERSIONS.entries()) seen[at]!.push(await timed(core))
    run.note(`\n${tableOf(seen[0]!, seen[1]!)}`)
    return undefined
  })
}
const suite: Suite = {
  about: "What single calls cost in both versions of the core",
  engines: PAGES,
  kernels: ONLY_NEW,
  parts: ["all"],
  limitMs: 5 * MINUTE_MS,
  when: When.Night,
  isHidden: true,
  site: () => Site.Core,
  build: buildCorePage,
  run: costs,
}
export default suite
