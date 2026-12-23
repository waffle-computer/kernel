/** Cases that go wrong in every way, for the test of the runner itself. The list of suites leaves it out. */
import { join } from "node:path"
import { Engine, Kernel, When } from "../runner/names.ts"
import { siteOf } from "../runner/sites.ts"
import type { Suite } from "../runner/suite.ts"
import type { TestRun, Work } from "../runner/test-run.ts"

const LIMIT_MS = 20_000
/** Nobody waits for it, and its name shows whose it is. */
function leaveProcess(run: TestRun): void {
  const link = join(run.plan.folder, "sleeper")
  Bun.spawnSync(["ln", "-sf", Bun.which("sleep")!, link])
  Bun.spawn(["setsid", link, "300"], { stdio: ["ignore", "ignore", "ignore"] }).unref()
}
async function runnerCheck(run: TestRun): Promise<void> {
  const cases: Readonly<Record<string, { work: Work; known?: string }>> = {
    right: { work: async () => undefined },
    wrong: { work: async () => "expected 1, got 2" },
    "known to fail": { work: async () => "as always", known: "nobody knows" },
    "fails no more": { work: async () => undefined, known: "it used to" },
    "ends its process": { work: async () => process.exit(3) },
    "goes on after that": { work: async () => undefined },
    "never ends": {
      async work() {
        leaveProcess(run)
        await new Promise(() => {})
      },
    },
  }
  const all = Object.entries(cases).map(([name, one]) => ({ name, ...one }))
  for (const { name, work, known } of run.choose(all)) await run.test(name, work, { known })
}
const suite: Suite = {
  about: "Cases that go wrong in every way",
  engines: [Engine.Bun],
  kernels: [Kernel.New],
  parts: ["1/1"],
  limitMs: LIMIT_MS,
  when: When.Change,
  site: siteOf,
  isHidden: true,
  run: runnerCheck,
}
export default suite
