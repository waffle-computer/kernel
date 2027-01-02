/** The disk Workers that ship, with buffers of mapped files, on real storage. They sleep, and still hear every message about one. */
import { TestPage } from "../runner/page.ts"
import { When } from "../runner/names.ts"
import { Site } from "../runner/sites.ts"
import { BROWSERS, MINUTE_MS, ONLY_NEW, type Suite } from "../runner/suite.ts"
import type { TestRun } from "../runner/test-run.ts"
import { Home, READY, type TestApi } from "../shared-memory/delivery/browser/shared.ts"

const LIMIT_MS = 2 * MINUTE_MS
const NAMES: Readonly<Record<Home, string>> = {
  [Home.Own]: "a page with a disk Worker of its own",
  [Home.Tab]: "a tab that got in line for its volume",
}
/** Runs in the page. */
const check = (home: Home): Promise<string> =>
  (globalThis as unknown as { api: TestApi }).api.check(home)

async function mappedDisk(run: TestRun): Promise<void> {
  const homes = run.choose(Object.values(Home).map((home) => ({ name: NAMES[home], home })))
  if (homes.length === 0) return
  const tab = await TestPage.open(run, Site.Delivery, { ready: READY })
  for (const { name, home } of homes) {
    const work = async (): Promise<undefined> => void (await tab.evaluate(check, home))
    await run.test(name, work, { limitMs: LIMIT_MS })
  }
}
const suite: Suite = {
  about: "The disk Workers that ship, with buffers of mapped files",
  engines: BROWSERS,
  kernels: ONLY_NEW,
  parts: ["all"],
  limitMs: 5 * MINUTE_MS,
  when: When.Change,
  site: () => Site.Delivery,
  run: mappedDisk,
}
export default suite
