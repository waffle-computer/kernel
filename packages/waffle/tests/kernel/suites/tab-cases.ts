/**
 * What happens to running programs when their tab is hidden, closed or loaded again, when the site's data is cleared, and
 * when WebKit's network process starts anew.
 */
import { navigateTestPage } from "../../../testing/browser-navigation.ts"
import { Engine } from "../runner/names.ts"
import { CLEAR } from "../runner/page.ts"
import type { Tabs } from "../runner/tabs.ts"

const LAST_FILES = "cat last1 last8"

/** Each gets a volume of its own. */
export const TAB_CASES: Readonly<Record<string, (t: Tabs, volume: string) => Promise<void>>> = {
  /** Hidden and visible again, and nobody else came. */
  async "hidden and back"(t, volume) {
    const tab = await t.open(volume)
    await t.record(tab)
    const before = await t.said(tab)
    const from = Date.now()
    await tab.call("hidden", true)
    await t.until(tab, "away")
    const awayMs = Date.now() - from
    await Bun.sleep(500)
    const again = Date.now()
    await tab.call("hidden", false)
    await t.until(tab, "leading")
    const backMs = Date.now() - again
    const after = await t.more(tab, before)
    t.check(
      "programs go on after a hidden time",
      after > before && (await t.verify(tab)) >= after,
      { before, after, awayMs, backMs },
    )
    await tab.page.close()
  },
  /** The only tab is loaded again. What it had written without a sync is there, and it starts at once. */
  async "reload of the only tab"(t, volume) {
    for (let i = 0; i < 3; i++) {
      const tab = await t.open(volume)
      await t.sh(tab, `cd /work; for n in 1 2 3 4 5 6 7 8; do echo ${i} >last$n; done`)
      const from = Date.now()
      await t.reload(tab)
      const loadedMs = Date.now() - from
      await t.inTime("open again", tab.call("open", volume))
      const [isRight, seen] = await t.keeps(tab, LAST_FILES, `${i}\n${i}\n`)
      const times = { loadedMs, worksMs: Date.now() - from }
      t.check("a reload keeps unsynced writes", isRight, { ...seen, ...times })
      await tab.page.close()
    }
  },
  /** The same when the tab closes. */
  async "the only tab is closed"(t, volume) {
    for (let i = 0; i < 3; i++) {
      const tab = await t.open(volume)
      await t.sh(tab, `cd /work; for n in 1 2 3 4 5 6 7 8; do echo ${i} >last$n; done`)
      await t.close(tab)
      const next = await t.open(volume)
      const [isRight, seen] = await t.keeps(next, LAST_FILES, `${i}\n${i}\n`)
      t.check("a closed tab keeps unsynced writes", isRight, seen)
      await next.page.close()
    }
  },
  /** On a computer a hidden tab goes on. */
  async "a hidden tab that keeps the volume"(t, volume) {
    const first = await t.bare()
    await t.inTime("open", first.call("open", volume, { keepsWhenHidden: true }))
    const second = await t.open(volume)
    await t.record(first)
    const before = await t.said(second)
    await first.call("hidden", true)
    const after = await t.more(second, before)
    const [one, two] = [await t.state(first), await t.state(second)]
    t.check(
      "a hidden leader goes on, and the other tab still sees it",
      after > before && one.state === "leading" && two.state === "following",
      { before, after, first: one.state, second: two.state },
    )
    await first.page.close()
    await second.page.close()
  },
  /** Hidden and visible again before it has let go. */
  async "a short look away"(t, volume) {
    const tab = await t.open(volume)
    await t.record(tab)
    for (let i = 0; i < 20; i++) {
      await tab.call("hidden", true)
      if (i % 2 === 0) await Bun.sleep(i)
      await tab.call("hidden", false)
      if (i % 3 === 0) await Bun.sleep(i)
    }
    await t.until(tab, "leading")
    const before = await t.said(tab)
    const after = await t.more(tab, before)
    t.check("twenty short looks away", after > before, { before, after })
    await tab.page.close()
  },
  /** Another tab leads meanwhile and only looks. */
  async "another tab only looked"(t, volume) {
    const [first, saw] = [await t.open(volume), await t.open(volume)]
    await t.record(first)
    const before = await t.said(first)
    await first.call("hidden", true)
    await t.until(saw, "leading")
    const there = await t.verify(saw)
    await saw.page.close()
    await first.call("hidden", false)
    await t.until(first, "leading")
    const after = await t.more(first, before)
    const { story } = await t.state(first)
    t.check(
      "programs live on when another tab only looked",
      there >= before && after > before && story.length === 0,
      { before, there, after, story },
    )
    await first.page.close()
  },
  /** Another tab leads meanwhile and writes. */
  async "another tab wrote"(t, volume) {
    const [first, other] = [await t.open(volume), await t.open(volume)]
    await t.record(first)
    const before = await t.said(first)
    await first.call("hidden", true)
    await t.until(other, "leading")
    await t.sh(other, "echo from the other tab >other; sync")
    // Both visible now, as in a split view: the first one shows what the other has, and waits.
    await first.call("hidden", false)
    const through = await t.sh(first, "cat other")
    const between = await t.state(first)
    await other.page.close()
    await t.until(first, "leading")
    const { story } = await t.state(first)
    const kept = await t.verify(first)
    const own = await t.sh(first, "cat other")
    const right =
      through.out === own.out &&
      own.out.startsWith("from") &&
      between.state === "returning" &&
      story.length === 1 &&
      kept >= before
    t.check("the first tab follows, and starts over on what the other wrote", right, {
      before,
      kept,
      between: between.state,
      story,
    })
    await first.page.close()
  },
  /** Both tabs come back once. The second one only looked before, so what it has in memory is older than the first one's file. */
  async "a tab that only looked comes back later"(t, volume) {
    const [first, saw] = [await t.open(volume), await t.open(volume)]
    await t.record(first)
    await first.call("hidden", true)
    await t.until(saw, "leading")
    await t.verify(saw)
    await saw.call("hidden", true)
    await t.until(saw, "away")
    await first.call("hidden", false)
    await t.until(first, "leading")
    const { out } = await t.sh(first, "files record saved 3")
    const one = await t.state(first)
    await first.call("hidden", true)
    await t.until(first, "away")
    await saw.call("hidden", false)
    await t.until(saw, "leading")
    const kept = (await t.sh(saw, "files verify saved")).out
    const two = await t.state(saw)
    t.check(
      "a tab that only looked ends its programs when it comes back to a changed volume",
      out === "1\n2\n3\n" && kept === "3\n" && one.story.length === 0 && two.story.length === 1,
      { out, kept, first: one.story, saw: two.story },
    )
    await saw.page.close()
    await first.page.close()
  },
  /** New logs, or trees, are written all the time here, so the first tab is often in the middle of one when it is hidden. */
  async "hidden while it writes a new tree"(t, volume) {
    const options = { checkpointAt: 16 << 10 }
    const [first, saw] = [await t.open(volume, options), await t.open(volume, options)]
    await t.sh(
      first,
      "mkdir /tree; for n in 1 2 3 4 5 6 7 8 9 10 11 12; do echo $n >/tree/$n; done",
    )
    await first.call("begin", "while :; do cp -r /tree t; rm -r t; done")
    await t.record(first)
    const rows: number[][] = []
    const checkpoints = async (): Promise<number> =>
      (await first.call<{ checkpoints: number }>("numbers")).checkpoints
    // On a slow computer the log needs longer to grow so large that it is cut.
    for (let i = 0; i < 8 || (i < 60 && (await checkpoints()) === 0); i++) {
      await Bun.sleep(Math.random() * 60)
      const before = await t.said(first)
      await first.call("hidden", true)
      await saw.call("hidden", false)
      await t.until(saw, "leading")
      const there = await t.verify(saw)
      await saw.call("hidden", true)
      await t.until(saw, "away")
      await first.call("hidden", false)
      await t.until(first, "leading")
      rows.push([before, there, await t.more(first, before), await t.verify(first)])
    }
    const { story } = await t.state(first)
    const cuts = await checkpoints()
    const isRight = rows.every(
      ([before, there, after, kept]) => there! >= before! && after! > before! && kept! >= after!,
    )
    t.check(
      "programs live on however often the tab is hidden while a new tree is written",
      isRight && story.length === 0 && cuts > 0,
      { rows, cuts, story },
    )
    await first.page.close()
    await saw.page.close()
  },
  /** Hidden again while it still waits for its turn: the tab that somebody looks at goes first. */
  async "hidden again while waiting"(t, volume) {
    const [first, other] = [await t.open(volume), await t.open(volume)]
    await t.record(first)
    const before = await t.said(first)
    await first.call("hidden", true)
    await t.until(other, "leading")
    await first.call("hidden", false)
    await t.until(first, "returning")
    const third = await t.open(volume)
    await first.call("hidden", true)
    await t.until(first, "away")
    await other.page.close()
    await t.until(third, "leading")
    const between = await t.state(first)
    await third.page.close()
    await Bun.sleep(200)
    const alone = await t.state(first)
    await first.call("hidden", false)
    await t.until(first, "leading")
    const after = await t.more(first, before)
    const { story } = await t.state(first)
    const right =
      between.state === "away" && alone.state === "away" && after > before && story.length === 0
    t.check("a hidden tab gives up its place, and its programs live on", right, {
      between: between.state,
      alone: alone.state,
      before,
      after,
      story,
    })
    await first.page.close()
  },
  /** Its page is busy when the site is cleared, so it hears of it only much later, when a new tab has files already. */
  async "cleared while its page stands still"(t, volume) {
    const first = await t.open(volume)
    await t.record(first)
    await first.call("hidden", true)
    await t.until(first, "away")
    const goOn = await t.standStill(first)
    let hasAnswered = false
    const answer = t.state(first).then(() => (hasAnswered = true))
    const page = await t.visit(CLEAR)
    const fresh = await t.open(volume)
    await t.sh(fresh, "echo new >/work/new; sync")
    const stoodStill = !hasAnswered
    await goOn()
    await answer
    await first.call("hidden", false)
    await t.until(first, "cleared")
    await t.sh(fresh, "echo more >/work/more; sync")
    await fresh.page.reload()
    await t.ready(fresh.page)
    await t.inTime("open again", fresh.call("open", volume))
    const { out } = await t.sh(fresh, "cat /work/new /work/more")
    const isRight = stoodStill && out === "new\nmore\n"
    const { story } = await t.state(first)
    t.check("a tab that hears late of a clear does no harm", isRight, { stoodStill, out, story })
    await first.page.close()
    await fresh.page.close()
    await page.close()
  },
  /** Its page is busy when the site is cleared, and its programs go on saving. So only the disk Worker can find out in time. */
  async "cleared while a program saves and its page stands still"(t, volume) {
    const first = await t.open(volume)
    await t.record(first)
    const goOn = await t.standStill(first)
    const page = await t.visit(CLEAR)
    // Twice as long as a disk Worker goes without asking whether the file is still there.
    await Bun.sleep(2000)
    await goOn()
    await t.until(first, "cleared")
    const { story } = await t.state(first)
    await first.page.close()
    const fresh = await t.open(volume)
    const { out, err } = await t.sh(fresh, "echo new >/work/new; sync; ls /work")
    t.check(
      "a clear that a busy page doesn't hear of leaves the site's files usable",
      out === "new\n" && story.length === 1,
      { out, err, story },
    )
    await fresh.page.close()
    await page.close()
  },
  async "a disk Worker from the app's own address"(t, volume) {
    const disk = "/disk-worker.js?mine"
    const tab = await t.open(volume, { sources: { disk } })
    const urls = tab.page.workers().map((worker) => worker.url())
    const { out } = await t.sh(tab, "echo kept >kept; sync; cat kept")
    t.check(
      "a tab takes its disk Worker from where the app says",
      urls.some((url) => url.endsWith(disk)) && out === "kept\n",
      { urls, out },
    )
    await tab.page.close()
  },
  /** Cleared under a leading and a following tab. A new one opens at once. */
  async "site data cleared"(t, volume) {
    const [first, second] = [await t.open(volume), await t.open(volume)]
    await t.record(first)
    const page = await t.context.newPage()
    const from = Date.now()
    await navigateTestPage(page, `${t.url}clear`)
    const clearMs = Date.now() - from
    await t.until(first, "cleared")
    await t.until(second, "cleared")
    // The second one waited in line, and has nothing else to say either.
    const [{ story }, { story: other }] = [await t.state(first), await t.state(second)]
    const fresh = await t.open(volume)
    const empty = await t.sh(fresh, "ls /work")
    await t.sh(fresh, "echo new >/work/new; sync")
    const freshMs = Date.now() - from
    await first.page.close()
    await second.page.close()
    await Bun.sleep(300)
    await fresh.page.reload()
    await t.ready(fresh.page)
    await t.inTime("open again", fresh.call("open", volume))
    const kept = await t.sh(fresh, "cat /work/new")
    t.check(
      "a clear ends both tabs, and the new one keeps its files",
      empty.out === "" &&
        kept.out === "new\n" &&
        story.length === 1 &&
        other.join() === story.join(),
      { clearMs, freshMs, kept: kept.out, err: kept.err, story, other },
    )
    await fresh.page.close()
    await page.close()
  },
  /** Chromium 159 opened the workspace's records for nobody after that, if the disk Worker had just opened them once more. */
  async "loaded again right after a clear"(t, volume) {
    const tab = await t.open(volume)
    await t.sh(tab, "echo old >old; sync")
    await tab.page.evaluate((path) => fetch(path).then(() => {}), `/${CLEAR}`)
    await tab.page.reload()
    await t.ready(tab.page)
    await t.inTime("open again", tab.call("open", volume))
    const { out } = await t.sh(tab, "echo new >new; sync; ls")
    t.check("the tab starts anew", out === "new\n", { out })
    await tab.page.close()
  },
  /** Its disk Worker sleeps without a file then. Firefox doesn't finish the clear before that one has answered it. */
  async "cleared while a tab is hidden that had the files"(t, volume) {
    const [first, second] = [await t.open(volume), await t.open(volume)]
    await t.sh(first, "echo old >old; sync")
    await first.call("hidden", true)
    await t.until(second, "leading")
    const from = Date.now()
    const page = await t.inTime("the clear", t.visit(CLEAR))
    const clearMs = Date.now() - from
    await t.until(first, "cleared")
    await t.until(second, "cleared")
    const [{ story }, { story: other }] = [await t.state(first), await t.state(second)]
    t.check(
      "a hidden tab doesn't hold up a clear, and both tabs only say that there was one",
      story.length === 1 && other.join() === story.join(),
      { clearMs, story, other },
    )
    await first.page.close()
    await second.page.close()
    await page.close()
  },
  /** Chromium's developer tools can delete the files and leave the rest. */
  async "only the files deleted"(t, volume) {
    if (t.engine !== Engine.Chromium) return
    const first = await t.open(volume)
    await t.record(first)
    const cdp = await t.context.newCDPSession(first.page)
    const from = Date.now()
    await cdp.send("Storage.clearDataForOrigin", {
      origin: t.url.slice(0, -1),
      storageTypes: "file_systems",
    })
    await t.until(first, "cleared")
    const noticedMs = Date.now() - from
    await first.page.reload()
    await t.ready(first.page)
    await t.inTime("open again", first.call("open", volume))
    await t.sh(first, "echo new >/work/new")
    const { out } = await t.sh(first, "cat /work/new; ls /work")
    t.check(
      "a tab notices that only its files were deleted, and a reload starts anew",
      out === "new\nnew\n",
      { noticedMs, out },
    )
    await first.page.close()
  },
  /** WebKit's network process ends while a program writes. */
  async "network process restarted"(t, volume) {
    if (t.engine !== Engine.WebKit) return
    const [first, second] = [await t.open(volume), await t.open(volume)]
    await t.recordSlowly(first)
    for (let i = 0; i < 3; i++) {
      const pids = await t.networkProcesses()
      if (pids.length !== 1) throw new Error(`one network process expected, not ${pids}`)
      process.kill(pids[0]!, "SIGKILL")
      await Bun.sleep(600)
      // What was saved just before the restart doesn't count.
      const before = await t.said(first)
      const after = await t.more(first, before)
      const { story } = await t.state(first)
      const follower = await t.state(second)
      t.check(
        "programs live on after a restart of the network process",
        after > before && story.length === 0 && follower.state === "following",
        { before, after, kept: await t.verify(first), story, follower: follower.state },
      )
    }
    await first.page.close()
    await t.until(second, "leading")
    // Its connection to the records ended with the process, which is no failure of this tab.
    const { story } = await t.state(second)
    t.check(
      "and the other tab still takes over",
      (await t.verify(second)) > 0 && story.length === 0,
      { story, times: await second.call("times") },
    )
    await second.page.close()
  },
}
