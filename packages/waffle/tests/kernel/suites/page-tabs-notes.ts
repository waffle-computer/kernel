/** What tabs note about changes that aren't saved yet, and what the next leader makes of it. */
import { navigateTestPage } from "../../../testing/browser-navigation.ts"
import { untilObserved } from "../../../testing/page-wait.ts"
import { Engine } from "../runner/names.ts"
import { type Bench, NOTHING_MS, STATE_MS, type TabsCase, unlike } from "./page-tabs-bench.ts"

/** After each write of a last save, which then takes a few times as long. */
const REST_MS = 60
/** Longer than such a save takes. */
const SAVED_MS = 2000
/** A tab that is left gets so long to note something. */
const SETTLE_MS = 10_000
/** For another site, Chromium already counts the page as kept when that one hears that it is left. */
function onAnotherSite({ site }: Bench): string {
  const url = new URL(site.url)
  url.hostname = "localhost"
  return url.href
}

export const NOTE_CASES: readonly TabsCase[] = [
  {
    name: "a tab that is ended in the middle of its last save has noted what is unsaved, and the next leader says so",
    only: Engine.Chromium,
    isPlain: true,
    async work(bench) {
      const a = await bench.bare("a")
      await a.call("hangsLater", STATE_MS)
      await a.call("join", bench.volume, false)
      await a.until("leader")
      await a.call("changeAndHang")
      const b = await bench.bare("b")
      const joining = b.call("joinOnceNoted", bench.volume, SETTLE_MS)
      await navigateTestPage(a.page, onAnotherSite(bench), { waitUntil: "commit" })
      if (!(await joining)) return "the first tab has noted nothing"
      // Chromium ends the first page as soon as this tab asks for a lock that the page has.
      await b.until("leader")
      const found = await b.sh("cat /work/first /work/second 2>/dev/null")
      const hears = async (): Promise<boolean> => (await b.seen()).heard.length > 0
      await untilObserved(hears, "what is lost", STATE_MS)
      return unlike([found, (await b.seen()).heard], ["saved\n", ["ChangesLostError"]])
    },
  },
  {
    name: "a tab that joins during the last save of the one before finds the last change, or hears that it is lost",
    only: Engine.Chromium,
    isPlain: true,
    async work(bench) {
      const a = await bench.bare("a")
      await a.call("leavesSlowly", REST_MS, STATE_MS)
      await a.call("join", bench.volume, false)
      await a.until("leader")
      await a.sh("echo first >/work/file; sync")
      const b = await bench.bare("b")
      await a.sh("echo last >>/work/file")
      // On a busy computer everything can be saved before the page is left, and then nobody notes anything.
      const joining = b.call("joinOnceNoted", bench.volume, SAVED_MS)
      await navigateTestPage(a.page, onAnotherSite(bench), { waitUntil: "commit" })
      await joining
      await b.until("leader")
      const isSaved = (await b.sh("cat /work/file")) === "first\nlast\n"
      const isRead = async (): Promise<boolean> =>
        (await b.call("notes", bench.volume)).length === 0
      await untilObserved(isRead, "the note is read", STATE_MS)
      await Bun.sleep(NOTHING_MS)
      bench.run.note(`the last change ${isSaved ? "was saved" : "is lost"}`)
      return unlike((await b.seen()).heard, isSaved ? [] : ["ChangesLostError"])
    },
  },
  {
    name: "a hidden tab has noted what is unsaved before its app hears that it is parked",
    async work(bench) {
      const a = await bench.bare("a")
      await a.call("hangsLater")
      await a.call("join", bench.volume, true)
      await a.until("leader")
      await a.call("changeAndHang")
      return unlike(await a.call("hideAndHear", bench.volume), [["parked", 1]])
    },
  },
  {
    name: "a tab that follows notes nothing when it is left, although its leader has not saved everything",
    async work(bench) {
      const a = await bench.bare("a")
      await a.call("hangsLater")
      await a.call("join", bench.volume, false)
      await a.until("leader")
      await a.call("changeAndHang")
      const b = await bench.open("b")
      await b.until("follower")
      await navigateTestPage(b.page, `${bench.site.url}?elsewhere`)
      return unlike(await a.call("notes", bench.volume), [])
    },
  },
]
