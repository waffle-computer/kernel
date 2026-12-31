/** The browser stops the first tab while it saves: what the other one hears meanwhile, and what is there afterwards. */
import { navigateTestPage } from "../../../testing/browser-navigation.ts"
import { untilObserved } from "../../../testing/page-wait.ts"
import { Engine } from "../runner/names.ts"
import {
  type Bench,
  NOTHING_MS,
  STATE_MS,
  type Tab,
  type TabsCase,
  unlike,
} from "./page-tabs-bench.ts"
import { enter, secondTab, twoTabs } from "./page-tabs-terminals.ts"

/** Says after each save how many there were. */
const SAVES = 'i=0; while :; do echo tick >>/work/ticks; sync; i=$((i+1)); echo "saved=$i"; done'
const SAVED = /saved=(\d+)\r\n/g
const COUNT = "wc -l </work/ticks"
const STOPS = 6
/** So long lies between two writes of a save. Half of it after the tab was told of one save, the next one has begun and isn't done. */
const REST_MS = 300
/** After each write of a last save, which then takes a few times as long. */
const LEAVING_REST_MS = 60
/** Another tab asks so often whether the leader was stopped, so it does that many times during such a save. */
const ASKING_MS = 3
type State = "frozen" | "active"

/** Chromium does this to a tab in the background. It hides the page for it, and nothing shows it again. */
async function lifeOf({ site }: Bench, { page }: Tab): Promise<(state: State) => Promise<void>> {
  const tools = await site.context.newCDPSession(page)
  return async (state) => void (await tools.send("Page.setWebLifecycleState", { state }))
}
/** So many saves the tab has been told of. */
async function told(tab: Tab): Promise<number> {
  const { text } = await tab.call("shown")
  return Number(Array.from(text.matchAll(SAVED), ([, count]) => count).at(-1) ?? 0)
}
/** The browser kept a page, and ended it when somebody asked for a lock that it had. */
const ASKED_FOR_ITS_LOCK = "weblocks-contention"
/** Why somebody who went back to this page did not find it as it was left. */
export const whyNotKept = ({ page }: Tab): Promise<string[]> =>
  page.evaluate(() => {
    const [entry] = performance.getEntriesByType("navigation") as (PerformanceNavigationTiming & {
      readonly notRestoredReasons?: { readonly reasons: readonly { readonly reason: string }[] }
    })[]
    return entry?.notRestoredReasons?.reasons.map(({ reason }) => reason) ?? ["it was kept"]
  })
/**
 * `isHidden`: the first tab says that it leads no more, and still has the volume. So the other one follows nobody, and its own disk Worker
 * waits in line.
 */
const leftWhileItWrites =
  (isHidden: boolean): TabsCase["work"] =>
  async (bench) => {
    const a = await bench.bare("a")
    await a.call("hangsLater")
    await a.call("join", bench.volume, isHidden)
    await a.until("leader")
    await a.call("changeAndHang")
    if (isHidden) await a.call("hide")
    const b = await bench.open("b")
    await b.until(isHidden ? "starting suspended-leader" : "follower")
    await navigateTestPage(a.page, `${bench.site.url}?elsewhere`)
    await b.until("leader")
    const found = await b.sh("cat /work/first /work/second 2>/dev/null")
    const hears = async (): Promise<boolean> => (await b.seen()).heard.length > 0
    await untilObserved(hears, "what is lost", STATE_MS)
    const { heard } = await b.seen()
    await a.page.goBack()
    return unlike(
      [found, heard, await whyNotKept(a)],
      ["saved\n", ["ChangesLostError"], [ASKED_FOR_ITS_LOCK]],
    )
  }
const toldMore = (tab: Tab, than: number): Promise<void> =>
  untilObserved(async () => (await told(tab)) > than, `a save after ${than}`, STATE_MS)

export const STOPPED_CASES: readonly TabsCase[] = [
  {
    name: "a tab that the browser stops in the background saves nothing and says so to nobody, and then goes on",
    only: Engine.Chromium,
    isPlain: true,
    async work(bench) {
      const [a, b] = await twoTabs(bench)
      const live = await lifeOf(bench, a)
      await enter(b, SAVES)
      await toldMore(b, 0)
      for (let stop = 0; stop < STOPS; stop++) {
        await live("frozen")
        // What it has said before is still on its way.
        await Bun.sleep(NOTHING_MS)
        const before = await told(b)
        await Bun.sleep(NOTHING_MS)
        const after = await told(b)
        await live("active")
        if (after !== before) return `it was told of ${after - before} saves by a stopped tab`
        await toldMore(b, after)
        await live("frozen")
        await live("active")
        await toldMore(b, await told(b))
      }
      const { story, error } = await b.seen()
      return unlike([story, error], [["follower"], null])
    },
  },
  {
    name: "after a tab is stopped in the middle of a save and closed, the other one leads and has all that it was told of",
    only: Engine.Chromium,
    isPlain: true,
    async work(bench) {
      const a = await bench.bare("a")
      await a.call("savesSlowly", REST_MS)
      await a.call("join", bench.volume, false)
      await a.until("leader")
      const b = await secondTab(bench, a)
      const live = await lifeOf(bench, a)
      await enter(b, SAVES)
      await toldMore(b, 1)
      await Bun.sleep(REST_MS / 2)
      await live("frozen")
      await Bun.sleep(NOTHING_MS)
      const count = await told(b)
      await a.close()
      await b.until("leader")
      const found = Number(await b.sh(COUNT))
      // It may have saved more that nobody was told of any more.
      return found >= count ? undefined : `${count} saves, and only ${found} are there`
    },
  },
  {
    name: "a tab that is left in the middle of a long write is kept for going back, and the other one leads all the same and says what is lost",
    only: Engine.Chromium,
    isPlain: true,
    work: leftWhileItWrites(false),
  },
  {
    name: "a tab that is hidden and then left in the middle of a long write is kept for going back, and one that has come meanwhile leads all the same",
    only: Engine.Chromium,
    isPlain: true,
    work: leftWhileItWrites(true),
  },
  {
    name: "a tab that is left for another site does its last save, although others ask all the time whether it was stopped",
    only: Engine.Chromium,
    isPlain: true,
    async work(bench) {
      const a = await bench.bare("a")
      await a.call("leavesSlowly", LEAVING_REST_MS, STATE_MS)
      await a.call("join", bench.volume, false)
      await a.until("leader")
      await a.sh("echo first >/work/file; sync")
      const b = await bench.open("b")
      await b.until("follower")
      await b.call("keepsAsking", bench.volume, ASKING_MS)
      await a.sh("echo last >>/work/file")
      // For another site, Chromium already counts the page as kept when that one hears that it is left.
      const elsewhere = new URL(bench.site.url)
      elsewhere.hostname = "localhost"
      await navigateTestPage(a.page, elsewhere.href)
      await b.until("leader")
      return unlike([await b.sh("cat /work/file"), (await b.seen()).heard], ["first\nlast\n", []])
    },
  },
]
