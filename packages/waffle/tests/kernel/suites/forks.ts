/** A shell whose copies for `fork` come in two files: each function in turn is missing from the first one. */
import { join } from "node:path"
import type { BashFunctions } from "../noted-forks.ts"
import { TWO_WAYS } from "../packed.ts"
import { ran } from "../runner/ran.ts"
import { When } from "../runner/names.ts"
import { BASH_FUNCTIONS, PACKAGE } from "../runner/places.ts"
import { Site } from "../runner/sites.ts"
import { PAGES, MINUTE_MS, ONLY_NEW, shareOf, shares, type Suite } from "../runner/suite.ts"
import type { TestRun } from "../runner/test-run.ts"
import { type ForkCase, forkCases, TWO_WAYS_CASES } from "./fork-cases.ts"
import { ForkPage, Program } from "./fork-page.ts"

const LIMIT_MS = 120_000
const filesIn = (folder: string): string => join(folder, "fork-copies")

/** Most of the time goes into the copies of `bash`, once for each function that forks have. */
const BUILT: readonly (readonly string[])[] = [[TWO_WAYS]].concat(
  shares(4).map((share) => [Program.Bash, share]),
)
async function build(folder: string): Promise<void> {
  const script = join(PACKAGE, "tests/kernel/runner/fork-copies.ts")
  await Promise.all(
    BUILT.map((what) => ran([process.execPath, script, filesIn(folder)].concat(what))),
  )
}

async function allCases(files: string): Promise<ForkCase[]> {
  const functions = (await Bun.file(
    join(files, Program.Bash, BASH_FUNCTIONS),
  ).json()) as BashFunctions
  return TWO_WAYS_CASES.concat(forkCases(functions, false), forkCases(functions, true))
}
async function forks(run: TestRun): Promise<void> {
  const files = filesIn(run.plan.folder)
  const chosen = run.choose(shareOf(run, await allCases(files)))
  if (chosen.length === 0) return
  const page = await ForkPage.open(run, files)
  for (const { name, work } of chosen) await page.page.test(name, () => work(page), LIMIT_MS)
}
const suite: Suite = {
  about: "A shell whose copies for fork are missing, late or from another build",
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
