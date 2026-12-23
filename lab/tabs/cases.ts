/**
 * What happens to running programs when their tab is hidden, when the site's data is cleared, and when WebKit's network
 * process is started again. Usage: bun cases.ts ENGINE [CASE...]
 */
import type { Page } from "playwright"
import { type Engine, NETWORK_PROCESS } from "./browser.ts"
import { type LabTab, openTabsLab } from "./lab.ts"

const [engine = "chromium", ...only] = process.argv.slice(2) as [Engine?, ...string[]]
const HANG_MS = 20_000
/** A program that goes on saves many records in this time. */
const MORE_MS = 10_000
const lab = await openTabsLab(engine)
let bad = 0
let volumes = 0

interface Shell { readonly out: string; readonly err: string; readonly status: number }
interface State { readonly state: string; readonly story: string[]; readonly leader?: string; readonly id: string }
async function inTime<T>(what: string, work: Promise<T>): Promise<T> {
  const done = await Promise.race([work.then((value) => ({ value })), Bun.sleep(HANG_MS)])
  if (!done) throw new Error(`HANG: ${what}. ${await states()}`)
  return done.value
}
/** For a hang: what every tab says of itself. */
async function states(): Promise<string> {
  const pages = lab.context.pages().filter((page) => page.url() !== "about:blank")
  const said = pages.map((page) => Promise.race([page.evaluate(`globalThis.tabs("state")`).catch(String), Bun.sleep(2000).then(() => "no answer")]))
  return JSON.stringify(await Promise.all(said))
}
const sh = (tab: LabTab, script: string): Promise<Shell> => inTime(script, tab.call<Shell>("sh", script))
const until = (tab: LabTab, ...states: string[]): Promise<string> => inTime(`until ${states}`, tab.call<string>("until", ...states))
const state = (tab: LabTab): Promise<State> => tab.call<State>("state")
const said = async (tab: LabTab): Promise<number> => Number((await sh(tab, "files said said")).out)
const verify = async (tab: LabTab): Promise<number> => Number((await sh(tab, "files verify rec")).out)
async function open(volume: string, { opener, ...options }: { opener?: Page; checkpointAt?: number } = {}): Promise<LabTab> {
  const tab = await lab.open(opener)
  await inTime("open", tab.call("open", volume, options))
  return tab
}
/** Wait until the program has saved more than `before` records, and say how many. */
async function more(tab: LabTab, before: number): Promise<number> {
  for (const end = Date.now() + MORE_MS; Date.now() < end; await Bun.sleep(20)) {
    const now = await said(tab)
    if (now > before) return now
  }
  return before
}
/** A program that writes and syncs one record after the other, in the background of the tab it began in. */
const record = async (tab: LabTab): Promise<void> => {
  await tab.call("begin", "files record rec 100000 >said")
  if ((await more(tab, 0)) === 0) throw new Error(`nothing was saved: ${await tab.call<string>("diagnose")}`)
}
function check(what: string, isRight: boolean, more: unknown): void {
  if (!isRight) bad++
  console.log(engine, isRight ? "ok   " : "WRONG", what, JSON.stringify(more))
}

const CASES: Readonly<Record<string, (volume: string) => Promise<void>>> = {
  /** Hidden and visible again, and nobody else came. */
  async "hidden and back"(volume) {
    const tab = await open(volume)
    await record(tab)
    const before = await said(tab)
    const from = Date.now()
    await tab.call("hidden", true)
    await until(tab, "away")
    const awayMs = Date.now() - from
    await Bun.sleep(500)
    const again = Date.now()
    await tab.call("hidden", false)
    await until(tab, "leading")
    const backMs = Date.now() - again
    const after = await more(tab, before)
    check("programs go on after a hidden time", after > before && (await verify(tab)) >= after, { before, after, awayMs, backMs })
    await tab.page.close()
  },
  /** The only tab is loaded again. What it had written without a sync is there, and it starts at once. */
  async "reload of the only tab"(volume) {
    for (let i = 0; i < 3; i++) {
      const tab = await open(volume)
      await sh(tab, `cd /work; for n in 1 2 3 4 5 6 7 8; do echo ${i} >last$n; done`)
      const from = Date.now()
      await tab.page.reload()
      await tab.page.waitForFunction("globalThis.tabs")
      const loadedMs = Date.now() - from
      await inTime("open again", tab.call("open", volume))
      const { out } = await sh(tab, "cat last1 last8")
      check("a reload keeps unsynced writes and does not wait", out === `${i}\n${i}\n`, { out, loadedMs, worksMs: Date.now() - from })
      await tab.page.close()
    }
  },
  /** The same when the tab closes. Playwright's own close tells the page nothing, so the tab closes itself. */
  async "the only tab is closed"(volume) {
    const opener = await lab.tab()
    for (let i = 0; i < 3; i++) {
      const tab = await open(volume, { opener })
      await sh(tab, `cd /work; for n in 1 2 3 4 5 6 7 8; do echo ${i} >last$n; done`)
      const gone = tab.page.waitForEvent("close")
      await tab.page.evaluate("void setTimeout(() => window.close())")
      await inTime("closed", gone)
      const next = await open(volume)
      const { out } = await sh(next, "cat last1 last8")
      check("a closed tab keeps unsynced writes", out === `${i}\n${i}\n`, { out })
      await next.page.close()
    }
  },
  /** On a computer a hidden tab goes on. */
  async "a hidden tab that keeps the volume"(volume) {
    const first = await lab.open()
    await inTime("open", first.call("open", volume, { keepsWhenHidden: true }))
    const second = await open(volume)
    await record(first)
    const before = await said(second)
    await first.call("hidden", true)
    const after = await more(second, before)
    const [one, two] = [await state(first), await state(second)]
    check("a hidden leader goes on, and the other tab still sees it", after > before && one.state === "leading" && two.state === "following", { before, after, first: one.state, second: two.state })
    await first.page.close()
    await second.page.close()
  },
  /** Hidden and visible again before it has let go. */
  async "a short look away"(volume) {
    const tab = await open(volume)
    await record(tab)
    for (let i = 0; i < 20; i++) {
      await tab.call("hidden", true)
      if (i % 2 === 0) await Bun.sleep(i)
      await tab.call("hidden", false)
      if (i % 3 === 0) await Bun.sleep(i)
    }
    await until(tab, "leading")
    const before = await said(tab)
    const after = await more(tab, before)
    check("twenty short looks away", after > before, { before, after })
    await tab.page.close()
  },
  /** Another tab leads meanwhile and only looks. */
  async "another tab only looked"(volume) {
    const [first, saw] = [await open(volume), await open(volume)]
    await record(first)
    const before = await said(first)
    await first.call("hidden", true)
    await until(saw, "leading")
    const there = await verify(saw)
    await saw.page.close()
    await first.call("hidden", false)
    await until(first, "leading")
    const after = await more(first, before)
    const { story } = await state(first)
    check("programs live on when another tab only looked", there >= before && after > before && story.length === 0, { before, there, after, story })
    await first.page.close()
  },
  /** The same, but the other page is left as a person leaves it. The browser then tells the page, which gives the file up itself. */
  async "another tab only looked and was left"(volume) {
    const first = await open(volume)
    await record(first)
    const rows: { readonly before: number; readonly there: number; readonly after: number; readonly left: { readonly isSaved: boolean } }[] = []
    for (const looks of [true, false]) {
      const saw = await open(volume)
      const before = await said(first)
      await first.call("hidden", true)
      await until(saw, "leading")
      const there = looks ? await verify(saw) : before
      await saw.page.goto("about:blank")
      const left = await first.call<{ readonly isSaved: boolean }>("left")
      await first.call("hidden", false)
      await until(first, "leading")
      rows.push({ before, there, after: await more(first, before), left })
    }
    const { story } = await state(first)
    const isRight = rows.every(({ before, there, after, left }) => there >= before && after > before && left.isSaved)
    check("programs live on when another tab only looked and was left", isRight && story.length === 0, { rows, story })
    await first.page.close()
  },
  /** Another tab leads meanwhile and writes. */
  async "another tab wrote"(volume) {
    const [first, other] = [await open(volume), await open(volume)]
    await record(first)
    const before = await said(first)
    await first.call("hidden", true)
    await until(other, "leading")
    await sh(other, "echo from the other tab >other")
    // Both visible now, as in a split view: the first one shows what the other has, and waits.
    await first.call("hidden", false)
    const through = await sh(first, "cat other")
    const between = await state(first)
    await other.page.close()
    await until(first, "leading")
    const { story } = await state(first)
    const kept = await verify(first)
    const own = await sh(first, "cat other")
    const right = through.out === own.out && own.out.startsWith("from") && between.state === "returning" && story.length === 1 && kept >= before
    check("the first tab follows, and starts over on what the other wrote", right, { before, kept, between: between.state, story })
    await first.page.close()
  },
  /** The same, and a Worker of the first tab never gives back the lock that its disk Worker wants. */
  async "another tab wrote, and a Worker stands still"(volume) {
    const [first, other] = [await open(volume), await open(volume)]
    await record(first)
    await first.call("hidden", true)
    await until(other, "leading")
    await sh(other, "echo from the other tab >other")
    // The program waits for the disk by now, so the disk Worker wants to wake it.
    await first.call("standStill")
    await other.page.close()
    await first.call("hidden", false)
    await until(first, "leading")
    const { out } = await sh(first, "cat other")
    const { story } = await state(first)
    check("a tab starts over although a Worker of its old system has the lock for good", out.startsWith("from") && story.length === 2, { out, story })
    await first.page.close()
  },
  /** Both tabs come back once. The second one only looked before, so what it has in memory is older than the first one's file. */
  async "a tab that only looked comes back later"(volume) {
    const [first, saw] = [await open(volume), await open(volume)]
    await record(first)
    await first.call("hidden", true)
    await until(saw, "leading")
    await verify(saw)
    await saw.call("hidden", true)
    await until(saw, "away")
    await first.call("hidden", false)
    await until(first, "leading")
    const { out } = await sh(first, "files record saved 3")
    const one = await state(first)
    await first.call("hidden", true)
    await until(first, "away")
    await saw.call("hidden", false)
    await until(saw, "leading")
    const kept = (await sh(saw, "files verify saved")).out
    const two = await state(saw)
    check("a tab that only looked ends its programs when it comes back to a changed volume", out === "1\n2\n3\n" && kept === "3\n" && one.story.length === 0 && two.story.length === 1, { out, kept, first: one.story, saw: two.story })
    await saw.page.close()
    await first.page.close()
  },
  /** New logs, or trees, are written all the time here, so the first tab is often in the middle of one when it is hidden. */
  async "hidden while it writes a new tree"(volume) {
    const options = { checkpointAt: 16 << 10 }
    const [first, saw] = [await open(volume, options), await open(volume, options)]
    await sh(first, "mkdir /tree; for n in 1 2 3 4 5 6 7 8 9 10 11 12; do echo $n >/tree/$n; done")
    await first.call("begin", "while :; do cp -r /tree t; rm -r t; done")
    await record(first)
    const rows: number[][] = []
    for (let i = 0; i < 8; i++) {
      await Bun.sleep(Math.random() * 60)
      const before = await said(first)
      await first.call("hidden", true)
      await saw.call("hidden", false)
      await until(saw, "leading")
      const there = await verify(saw)
      await saw.call("hidden", true)
      await until(saw, "away")
      await first.call("hidden", false)
      await until(first, "leading")
      rows.push([before, there, await more(first, before), await verify(first)])
    }
    const { story } = await state(first)
    const { checkpoints } = await first.call<{ checkpoints: number }>("numbers")
    const isRight = rows.every(([before, there, after, kept]) => there! >= before! && after! > before! && kept! >= after!)
    check("programs live on however often the tab is hidden while a new tree is written", isRight && story.length === 0 && checkpoints > 0, { rows, checkpoints, story })
    await first.page.close()
    await saw.page.close()
  },
  /** Hidden again while it still waits for its turn: the tab that somebody looks at goes first. */
  async "hidden again while waiting"(volume) {
    const [first, other] = [await open(volume), await open(volume)]
    await record(first)
    const before = await said(first)
    await first.call("hidden", true)
    await until(other, "leading")
    await first.call("hidden", false)
    await until(first, "returning")
    const third = await open(volume)
    await first.call("hidden", true)
    await until(first, "away")
    await other.page.close()
    await until(third, "leading")
    const between = await state(first)
    await third.page.close()
    await Bun.sleep(200)
    const alone = await state(first)
    await first.call("hidden", false)
    await until(first, "leading")
    const after = await more(first, before)
    const { story } = await state(first)
    const right = between.state === "away" && alone.state === "away" && after > before && story.length === 0
    check("a hidden tab gives up its place, and its programs live on", right, { between: between.state, alone: alone.state, before, after, story })
    await first.page.close()
  },
  /** Frozen by the browser when the site is cleared, so it hears of it only much later, when a new tab has files already. */
  async "cleared while frozen"(volume) {
    if (engine !== "chromium") return
    const first = await open(volume)
    await record(first)
    await first.call("hidden", true)
    await until(first, "away")
    const cdp = await lab.context.newCDPSession(first.page)
    await cdp.send("Page.setWebLifecycleState", { state: "frozen" })
    const page = await lab.context.newPage()
    await page.goto(`${lab.origin}clear`)
    const fresh = await open(volume)
    await sh(fresh, "echo new >/work/new")
    await cdp.send("Page.setWebLifecycleState", { state: "active" })
    await first.call("hidden", false)
    await until(first, "cleared")
    await sh(fresh, "echo more >/work/more")
    await fresh.page.reload()
    await fresh.page.waitForFunction("globalThis.tabs")
    await inTime("open again", fresh.call("open", volume))
    const { out } = await sh(fresh, "cat /work/new /work/more")
    check("a tab that was frozen during a clear does no harm later", out === "new\nmore\n", { out, story: (await state(first)).story })
    await first.page.close()
    await fresh.page.close()
    await page.close()
  },
  /** Cleared under a leading and a following tab. A new one opens at once. */
  async "site data cleared"(volume) {
    const [first, second] = [await open(volume), await open(volume)]
    await record(first)
    const page = await lab.context.newPage()
    const from = Date.now()
    await page.goto(`${lab.origin}clear`)
    const clearMs = Date.now() - from
    await until(first, "cleared")
    await until(second, "cleared")
    const { story } = await state(first)
    const fresh = await open(volume)
    const empty = await sh(fresh, "ls /work")
    await sh(fresh, "echo new >/work/new")
    const freshMs = Date.now() - from
    await first.page.close()
    await second.page.close()
    await Bun.sleep(300)
    await fresh.page.reload()
    await fresh.page.waitForFunction("globalThis.tabs")
    await inTime("open again", fresh.call("open", volume))
    const kept = await sh(fresh, "cat /work/new")
    check("a clear ends both tabs, and the new one keeps its files", empty.out === "" && kept.out === "new\n" && story.length === 1, { clearMs, freshMs, kept: kept.out, err: kept.err, story })
    await fresh.page.close()
    await page.close()
  },
  /** Chromium's developer tools can delete the files and leave the rest. */
  async "only the files deleted"(volume) {
    if (engine !== "chromium") return
    const first = await open(volume)
    await record(first)
    const cdp = await lab.context.newCDPSession(first.page)
    const from = Date.now()
    await cdp.send("Storage.clearDataForOrigin", { origin: lab.origin.slice(0, -1), storageTypes: "file_systems" })
    await until(first, "cleared")
    const noticedMs = Date.now() - from
    await first.page.reload()
    await first.page.waitForFunction("globalThis.tabs")
    await inTime("open again", first.call("open", volume))
    await sh(first, "echo new >/work/new")
    const { out } = await sh(first, "cat /work/new; ls /work")
    check("a tab notices that only its files were deleted, and a reload starts anew", out === "new\nnew\n", { noticedMs, out })
    await first.page.close()
  },
  /** WebKit's network process ends while a program writes. */
  async "network process restarted"(volume) {
    if (engine !== "webkit") return
    const [first, second] = [await open(volume), await open(volume)]
    await record(first)
    for (let i = 0; i < 3; i++) {
      const pids = await lab.processes(NETWORK_PROCESS)
      if (pids.length !== 1) throw new Error(`one network process expected, not ${pids}`)
      process.kill(pids[0]!, "SIGKILL")
      await Bun.sleep(600)
      // What was saved just before the restart doesn't count.
      const before = await said(first)
      const after = await more(first, before)
      if (after === before) console.log(await first.call<string>("diagnose"))
      const { story } = await state(first)
      const follower = await state(second)
      check("programs live on after a restart of the network process", after > before && story.length === 0 && follower.state === "following", { before, after, kept: await verify(first), story, follower: follower.state })
    }
    await first.page.close()
    await until(second, "leading")
    check("and the other tab still takes over", (await verify(second)) > 0, await second.call("times"))
    await second.page.close()
  },
}

for (const [name, work] of Object.entries(CASES)) {
  if (only.length > 0 && !only.some((part) => name.includes(part))) continue
  try {
    await work(`v${volumes++}`)
  } catch (error) {
    bad++
    console.log(engine, "FAILED", name, String((error as Error).stack ?? error).slice(0, 900))
  }
  // The browser's first, empty page stays: WebKit's ends with its last one.
  for (const page of lab.context.pages()) if (page.url() !== "about:blank") await page.close().catch(() => undefined)
}
console.log(engine, lab.version, bad ? `${bad} WRONG` : "ok")
await lab.close()
process.exit(bad ? 1 : 0)
