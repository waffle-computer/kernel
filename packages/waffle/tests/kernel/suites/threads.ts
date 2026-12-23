/** Programs with threads, and the released `git` and `rg`. */
import { GIT_CASES } from "../../../../../lab/threads/git-cases.ts"
import { SHORT_TURNS, THREAD_CASES } from "../../../../../lab/threads/thread-cases.ts"
import { kernelGuests, USUAL } from "../runner/kernel-guests.ts"
import { type BootOptions, KernelPage } from "../runner/kernel-page.ts"
import { When } from "../runner/names.ts"
import { Site } from "../runner/sites.ts"
import { BROWSERS, MINUTE_MS, ONLY_NEW, type Suite } from "../runner/suite.ts"
import type { TestRun } from "../runner/test-run.ts"
import { named, runInPage } from "./script-cases.ts"

const WAYS: Readonly<Record<string, BootOptions>> = {
  /** One Worker to begin with, so every thread but the first waits for a new one, or takes turns, which are short. */
  one: { workers: 1, host: SHORT_TURNS },
  /** What a page gets that asks for nothing: others come when they are wanted, and end soon. */
  usual: { restMs: 200 },
  busy: { workers: 6, warm: 4 },
  opfs: { workers: 6, warm: 4, volume: "threads" },
  /** Each thread needs a Worker here, and one case makes 32. */
  park: { workers: 40, warm: 6, wait: "park", host: { spread: "none" } } as BootOptions,
}
const suite: Suite = {
  about: "Programs with threads, git and rg",
  engines: BROWSERS,
  kernels: ONLY_NEW,
  usesNewLibrary: true,
  parts: Object.keys(WAYS),
  limitMs: 5 * MINUTE_MS,
  when: When.Change,
  site: () => Site.New,
  guests: () => kernelGuests(...USUAL, "threads"),
  async run(run: TestRun): Promise<void> {
    const { part } = run.plan
    await runInPage(run, named(part, { git: GIT_CASES, threads: THREAD_CASES }), async () => {
      const page = await KernelPage.open(run)
      await page.boot(WAYS[part])
      return page
    })
  },
}
export default suite
