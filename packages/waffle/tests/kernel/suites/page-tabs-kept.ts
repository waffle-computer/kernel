/**
 * Another start gets in line for a workspace, or is refused it, while its owner is well. In Chromium the question who has which lock ends
 * every page that the browser keeps for going back and that has a lock. So such a start may not ask it.
 */
import { navigateTestPage } from "../../../testing/browser-navigation.ts"
import { untilObserved } from "../../../testing/page-wait.ts"
import type { Alone } from "../page/api/tabs/alone.ts"
import { Engine } from "../runner/names.ts"
import {
  type Bench,
  NOTHING_MS,
  STATE_MS,
  type Tab,
  type TabsCase,
  unlike,
} from "./page-tabs-bench.ts"

/** The last save takes about a second with this, so it is under way when the other start looks who has the workspace. */
const LEAVING_REST_MS = 150
/** A little less than a start waits before that look. */
const BEFORE_LOOK_MS = 400
/** Longer than it waits. */
const LOOKED_MS = 1500
const WAITS = "lock-waiting"

const alone = (tab: Tab, what: string, isThere: (seen: Alone) => boolean): Promise<void> =>
  untilObserved(async () => isThere(await tab.call("alone")), `${tab.name}: ${what}`, STATE_MS)
const isReady = (tab: Tab): Promise<void> => alone(tab, "ready", (seen) => seen.isReady)
const isWaiting = (tab: Tab): Promise<void> =>
  alone(tab, WAITS, ({ stages }) => stages.some((stage) => stage === WAITS))
const isRefused = (tab: Tab): Promise<void> =>
  alone(tab, "refused", ({ failure }) => failure === "WORKSPACE_BUSY")

/** For another site, Chromium already counts the page as kept when that one hears that it is left. */
async function leaveForOtherSite({ site }: Bench, { page }: Tab): Promise<void> {
  const elsewhere = new URL(site.url)
  elsewhere.hostname = "localhost"
  await navigateTestPage(page, elsewhere.href)
}
const keptBeside = (
  what: string,
  onBusy: "wait" | "error",
  isThere: (tab: Tab) => Promise<void>,
): TabsCase => ({
  name: `a page with another workspace that the browser keeps for going back stays as it was left when a second start of a workspace ${what}`,
  only: Engine.Chromium,
  isPlain: true,
  async work(bench) {
    const [key, other] = [`return-${bench.volume}`, `${bench.volume}-other`]
    const kept = await bench.bare("kept")
    await kept.call("startAlone", bench.volume, "wait")
    await isReady(kept)
    await kept.call("tellsReturn", key)
    const owner = await bench.bare("owner")
    await owner.call("startAlone", other, "wait")
    await isReady(owner)
    await navigateTestPage(kept.page, `${bench.site.url}?elsewhere`)
    await Bun.sleep(NOTHING_MS)
    const second = await bench.bare("second")
    await second.call("startAlone", other, onBusy)
    await isThere(second)
    await Bun.sleep(LOOKED_MS)
    // Playwright waits in vain for a page that comes back without being loaded.
    void kept.page.goBack().catch(() => undefined)
    const hasReturned = (): Promise<boolean | undefined> => owner.call("hasReturned", key)
    await untilObserved(async () => (await hasReturned()) !== undefined, "a return", STATE_MS)
    return unlike(await hasReturned(), true)
  },
})
export const KEPT_CASES: readonly TabsCase[] = [
  {
    name: "a tab that is left for another site does its last save, although another start gets in line for its workspace just before",
    only: Engine.Chromium,
    isPlain: true,
    async work(bench) {
      const a = await bench.bare("a")
      await a.call("leavesSlowly", LEAVING_REST_MS, STATE_MS)
      await a.call("join", bench.volume, false)
      await a.until("leader")
      await a.sh("echo first >/work/file; sync")
      const b = await bench.bare("b")
      await b.call("startAlone", bench.volume, "wait")
      await isWaiting(b)
      await Bun.sleep(BEFORE_LOOK_MS)
      await a.sh("echo last >>/work/file")
      await leaveForOtherSite(bench, a)
      await isReady(b)
      return unlike(
        [await b.sh("cat /work/file"), (await b.call("alone")).heard],
        ["first\nlast\n", []],
      )
    },
  },
  keptBeside("waits", "wait", isWaiting),
  keptBeside("is refused", "error", isRefused),
]
