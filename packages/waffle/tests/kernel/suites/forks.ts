/** Shells whose copies for `fork` come in two files: each function in turn is missing from the first one. */
import { join } from "node:path"
import { type ForkList, TWO_WAYS } from "../packed.ts"
import { ran } from "../runner/ran.ts"
import { When } from "../runner/names.ts"
import { FORK_LISTS, PACKAGE } from "../runner/places.ts"
import { Site } from "../runner/sites.ts"
import { PAGES, MINUTE_MS, ONLY_NEW, shareOf, shares, type Suite } from "../runner/suite.ts"
import type { TestRun } from "../runner/test-run.ts"
import { type ForkCase, forkCases, TWO_WAYS_CASES } from "./fork-cases.ts"
import { ForkPage, Program } from "./fork-page.ts"

const LIMIT_MS = 120_000
const filesIn = (folder: string): string => join(folder, "fork-copies")

/** Most of the time goes into the copies of `bash`, once for each function that forks have. */
const BUILT: readonly (readonly string[])[] = [[TWO_WAYS], [Program.Dash]].concat(
  shares(4).map((share) => [Program.Bash, share]),
)
async function build(folder: string): Promise<void> {
  const script = join(PACKAGE, "tests/kernel/runner/fork-copies.ts")
  await Promise.all(
    BUILT.map((what) => ran([process.execPath, script, filesIn(folder)].concat(what))),
  )
}

async function allCases(): Promise<ForkCase[]> {
  const cases = Array.from(TWO_WAYS_CASES)
  for (const program of Object.values(Program)) {
    const list = await Bun.file(join(FORK_LISTS, `${program}.json`)).json()
    const { functions } = list as ForkList
    cases.push(...forkCases(program, functions, false), ...forkCases(program, functions, true))
  }
  return cases
}
async function forks(run: TestRun): Promise<void> {
  const chosen = run.choose(shareOf(run, await allCases()))
  if (chosen.length === 0) return
  const page = await ForkPage.open(run, filesIn(run.plan.folder))
  for (const { name, work } of chosen) await page.page.test(name, () => work(page), LIMIT_MS)
}
const suite: Suite = {
  about: "Shells whose copies for fork are missing, late or from another build",
  engines: PAGES,
  kernels: ONLY_NEW,
  usesNewLibrary: true,
  parts: shares(8),
  limitMs: 10 * MINUTE_MS,
  when: When.Night,
  site: () => Site.New,
  build,
  run: forks,
}
export default suite
