/** Real tabs of a browser that share a workspace through `joinWorkspace`: who leads, and who goes on when a tab ends. */
import type { Page } from "playwright"
import { navigateTestPage } from "../../../testing/browser-navigation.ts"
import { untilObserved } from "../../../testing/page-wait.ts"
import type { Seen, SharedTab } from "../page/api/tabs/in-page.ts"
import { processesOf } from "../runner/folder.ts"
import { Engine, When } from "../runner/names.ts"
import { CLEAR, TestPage } from "../runner/page.ts"
import { Site } from "../runner/sites.ts"
import { BROWSERS, MINUTE_MS, ONLY_NEW, shareOf, shares, type Suite } from "../runner/suite.ts"
import type { TestRun } from "../runner/test-run.ts"

const READY = "shared"
const LIMIT_MS = MINUTE_MS
const STATE_MS = 30_000
/** For so long a page stands still that another tab can't wake. Longer than that one waits before it says that nobody answers. */
const STILL_MS = 8000
/** A tab that should do nothing gets so long to do something. */
const NOTHING_MS = 500
/** In Chromium before this one, a clear while two tabs have files open often breaks the site's storage until the browser is started again. */
const REPAIRED_CHROMIUM = 161
const isOldChromium = ({ plan, version }: TestRun): boolean =>
  plan.engine === Engine.Chromium && Number.parseInt(version, 10) < REPAIRED_CHROMIUM
const RESTART = "STORAGE_RESTART_REQUIRED"
const NETWORK_PROCESS = /NetworkProcess/

type Op = keyof SharedTab
type Asked = readonly [op: Op, args: readonly unknown[]]
const inPage = ([op, args]: Asked): unknown =>
  (globalThis as unknown as { shared: Record<string, (...args: unknown[]) => unknown> }).shared[
    op
  ]!(...args)

class Tab {
  constructor(
    readonly name: string,
    readonly page: Page,
    private readonly site: TestPage,
  ) {}
  call<O extends Op>(
    op: O,
    ...args: Parameters<SharedTab[O]>
  ): Promise<Awaited<ReturnType<SharedTab[O]>>> {
    return this.page.evaluate(inPage, [op, args] as Asked) as never
  }
  seen = (): Promise<Seen> => this.call("seen")
  async until(...wanted: readonly string[]): Promise<Seen> {
    let seen: Seen | undefined
    const isThere = async (): Promise<boolean> => wanted.includes((seen = await this.seen()).now)
    await untilObserved(isThere, `${this.name}: ${wanted.join(" or ")}`, STATE_MS).catch(
      (error: unknown) => {
        throw new Error(`${String(error)}, but ${JSON.stringify(seen)}`)
      },
    )
    return seen!
  }
  sh = (script: string): Promise<string> => this.call("sh", script)
  async reload(): Promise<void> {
    await this.page.reload()
    await this.site.whenReady(this.page)
  }
  close = (): Promise<void> => this.page.close()
}
class Bench {
  constructor(
    readonly run: TestRun,
    readonly site: TestPage,
    readonly volume: string,
  ) {}
  /** One that has not joined. */
  async bare(name: string): Promise<Tab> {
    const page = await this.site.context.newPage()
    await navigateTestPage(page, this.site.url)
    await this.site.whenReady(page)
    return new Tab(name, page, this.site)
  }
  async open(name: string, isPhone = false): Promise<Tab> {
    const tab = await this.bare(name)
    await tab.call("join", this.volume, isPhone)
    return tab
  }
  async leader(name: string, isPhone = false): Promise<Tab> {
    const tab = await this.open(name, isPhone)
    await tab.until("leader")
    return tab
  }
  async clear(): Promise<void> {
    const page = await this.site.context.newPage()
    await navigateTestPage(page, this.site.url + CLEAR)
    await page.close()
  }
  /** The older Chromium can break the site's storage in a clear while somebody has files open. Another clear repairs that. */
  async leaderAfterClear(name: string): Promise<Tab> {
    const tab = await this.open(name)
    const { error } = await tab.call("settled")
    if (error !== RESTART || !isOldChromium(this.run)) return tab
    this.run.note(`${this.run.version} lost the site's storage in a clear`)
    await tab.close()
    await this.clear()
    return this.leader(name)
  }
  async networkProcesses(): Promise<number[]> {
    const pids = await processesOf(this.site.profile)
    const command = ["ps", "-ww", "-o", "pid=,args=", "-p", pids.join(",")]
    const lines = (await new Response(Bun.spawn(command).stdout).text()).split("\n")
    return lines
      .filter((line) => NETWORK_PROCESS.test(line))
      .map((line) => Number.parseInt(line, 10))
  }
  async closeAll(): Promise<void> {
    // The first page stays: WebKit ends with its last one.
    const others = this.site.context.pages().filter((page) => page !== this.site.page)
    for (const page of others) await page.close().catch(() => undefined)
  }
}
const unlike = (got: unknown, right: unknown): string | undefined =>
  JSON.stringify(got) === JSON.stringify(right)
    ? undefined
    : `got ${JSON.stringify(got)}, not ${JSON.stringify(right)}`

interface TabsCase {
  readonly name: string
  readonly work: (bench: Bench) => Promise<string | undefined>
  /** It needs something that only this one has. */
  readonly only?: Engine
  readonly clearsShared?: boolean
}
const CASES: readonly TabsCase[] = [
  {
    name: "a second tab starts nothing, and goes on with the files when the first is closed",
    async work(bench) {
      const a = await bench.leader("a")
      await a.sh("echo one >/work/file; sync")
      const b = await bench.open("b")
      const { starts } = await b.until("follower")
      await a.close()
      await b.until("leader")
      return unlike(
        [starts, await b.sh("cat /work/file"), (await b.seen()).story],
        [0, "one\n", ["follower", "joining", "starting", "leader"]],
      )
    },
  },
  {
    name: "a leader that is loaded again follows the tab that went on",
    async work(bench) {
      const a = await bench.leader("a")
      await a.sh("echo one >/work/file; sync")
      const b = await bench.open("b")
      await b.until("follower")
      await a.reload()
      await b.until("leader")
      await a.call("join", bench.volume, false)
      const { starts } = await a.until("follower")
      return unlike([starts, await b.sh("cat /work/file")], [0, "one\n"])
    },
  },
  {
    name: "of two tabs that join at the same time one leads",
    async work(bench) {
      const [a, b] = [await bench.bare("a"), await bench.bare("b")]
      await Promise.all([a, b].map((tab) => tab.call("join", bench.volume, false)))
      const seen = await Promise.all([a, b].map((tab) => tab.until("leader", "follower")))
      await Bun.sleep(NOTHING_MS)
      const roles = (await Promise.all([a.seen(), b.seen()])).map(({ now }) => now).toSorted()
      return unlike(
        [roles, seen.every(({ starts }) => starts <= 1)],
        [["follower", "leader"], true],
      )
    },
  },
  {
    name: "a tab that leaves gives the workspace to the next one",
    async work(bench) {
      const a = await bench.leader("a")
      await a.sh("echo one >/work/file")
      const b = await bench.open("b")
      await b.until("follower")
      const why = await a.call("leave")
      await b.until("leader")
      const { now, error } = await a.seen()
      return unlike(
        [why, now, error, await b.sh("cat /work/file")],
        [undefined, "ended", undefined, "one\n"],
      )
    },
  },
  {
    name: "nothing is left of a tab that has joined, led and left",
    async work(bench) {
      const tab = await bench.bare("a")
      const left = await tab.call("leftAfter", bench.volume)
      return unlike([left, await tab.call("locks")], [{}, []])
    },
  },
  {
    name: "a tab waits until the runtime that its page has already is gone",
    async work(bench) {
      const tab = await bench.bare("a")
      const before = await tab.call("joinBeside", bench.volume)
      const { starts } = await tab.until("leader")
      return unlike([before, starts], [["starting retirement", "0"], 1])
    },
  },
  {
    name: "a hidden phone tab gives the volume away, and its programs go on when nobody has written",
    async work(bench) {
      const a = await bench.leader("a", true)
      await a.call("begin", "while :; do echo tick >>/work/ticks; sleep 0.05; done")
      await a.sh("while [ ! -e /work/ticks ]; do sleep 0.01; done")
      await a.call("hide")
      await a.until("parked")
      const lock = `volume:${bench.volume}`
      await untilObserved(async () => !(await a.call("locks")).includes(lock), "a free volume")
      await a.call("show")
      const { starts, story } = await a.until("leader")
      const count = async (): Promise<number> => Number(await a.sh("wc -l </work/ticks"))
      const before = await count()
      await untilObserved(async () => (await count()) > before, "programs that go on")
      return unlike([starts, story], [1, ["starting", "leader", "parked", "leader"]])
    },
  },
  {
    name: "another tab goes on with a hidden phone tab's files, and they take turns",
    async work(bench) {
      const a = await bench.leader("a", true)
      await a.sh("echo a >/work/file")
      const b = await bench.open("b", true)
      await b.until("follower")
      await a.call("hide")
      await b.until("leader")
      await b.sh("echo b >>/work/file")
      await a.call("show")
      await a.until("follower")
      await b.call("hide")
      await a.until("leader")
      const { starts, error } = await a.seen()
      return unlike([starts, error, await a.sh("cat /work/file")], [2, undefined, "a\nb\n"])
    },
  },
  {
    name: "a hidden tab whose page stands still keeps nobody out, and then sees what the other tab wrote",
    async work(bench) {
      const a = await bench.leader("a", true)
      await a.sh("echo a >/work/file")
      const b = await bench.open("b")
      await b.until("follower")
      const { engine } = bench.run.plan
      const limitMs = engine === Engine.Chromium ? STATE_MS : STILL_MS
      const standing = a.call("hideAndStandStill", bench.volume, limitMs)
      // It leads only once the other one is hidden, and that one stands still from then on.
      await b.until("leader")
      await b.sh("echo b >>/work/file")
      await b.call("wake", bench.volume)
      await b.close()
      const wasWoken = await standing
      await a.call("show")
      await untilObserved(async () => {
        const { now, starts } = await a.seen()
        return now === "leader" && starts === 2
      }, "a leads anew")
      // WebKit asks the page before its Worker can close a file, and Firefox may run both tabs in one thread. So there the other
      // tab gets the files only when this one goes on.
      if (!wasWoken && engine === Engine.Chromium) return "the other tab waited for this page"
      return unlike(await a.sh("cat /work/file"), "a\nb\n")
    },
  },
  {
    name: "what the leader publishes reaches a tab that comes later, and the next change too",
    async work(bench) {
      const a = await bench.leader("a")
      await a.call("publish", { windows: 1 })
      const b = await bench.open("b")
      const { published } = await b.until("follower")
      await a.call("publish", { windows: 2 })
      const hasSecond = async (): Promise<boolean> =>
        JSON.stringify((await b.seen()).published) === '{"windows":2}'
      await untilObserved(hasSecond, "the second state")
      return unlike(published, { windows: 1 })
    },
  },
  {
    name: "a tab says that a silent one has the files, and follows that when it speaks again",
    async work(bench) {
      const a = await bench.leader("a")
      const b = await bench.bare("b")
      const isFirefox = bench.run.plan.engine === Engine.Firefox
      const standing = a.call("standStill", bench.volume, isFirefox ? STILL_MS : STATE_MS)
      // Until then it still answers.
      await untilObserved(() => b.call("seesStill", bench.volume), "a silent leader", STATE_MS)
      await b.call("join", bench.volume, false)
      const { now } = await b.until("starting suspended-leader", "follower")
      await b.call("wake", bench.volume)
      await standing
      const { starts } = await b.until("follower")
      // Firefox may run both tabs in one thread. Then this one stood still too, and heard the answer first.
      if (now === "follower" && !isFirefox) return "it followed a tab that could not answer"
      return unlike([starts, (await a.seen()).starts], [now === "follower" ? 0 : 1, 1])
    },
  },
  {
    name: "the leader goes on after WebKit's network process was started anew, and the other tab follows it",
    only: Engine.WebKit,
    async work(bench) {
      const a = await bench.leader("a")
      const b = await bench.open("b")
      await b.until("follower")
      const [pid] = await bench.networkProcesses()
      if (pid === undefined) return "there is no network process"
      process.kill(pid, "SIGKILL")
      await Bun.sleep(NOTHING_MS)
      const said = await a.sh("echo on >/work/file; sync; cat /work/file")
      await Bun.sleep(NOTHING_MS)
      const [one, two] = await Promise.all([a.seen(), b.seen()])
      return unlike([said, one.now, two.now], ["on\n", "leader", "follower"])
    },
  },
  {
    name: "a busy leader hears that the site's data was cleared, and a new tab keeps what it writes",
    async work(bench) {
      const a = await bench.leader("a")
      await a.call("begin", "while :; do echo more >>/work/more; done")
      await a.sh("while [ ! -e /work/more ]; do sleep 0.01; done")
      await bench.clear()
      const { error } = await a.until("ended")
      const b = await bench.leaderAfterClear("b")
      await b.sh("echo new >/work/file; sync")
      await a.close()
      await b.reload()
      await b.call("join", bench.volume, false)
      await b.until("leader")
      return unlike([error, await b.sh("cat /work/file; ls /work")], ["OWNER_LOST", "new\nfile\n"])
    },
  },
  {
    name: "after a clear, a tab that followed starts anew or asks for a reload, and a new one has files",
    clearsShared: true,
    async work(bench) {
      const a = await bench.leader("a")
      const b = await bench.open("b")
      await b.until("follower")
      await bench.clear()
      const { error } = await a.until("ended")
      const old = await b.until("ended", "leader")
      const c = await bench.open("c")
      const next = await c.until("follower", "leader")
      const isRight =
        old.now === "ended"
          ? old.error === "OWNER_LOST" && next.now === "leader"
          : next.now === "follower"
      return isRight ? unlike(error, "OWNER_LOST") : JSON.stringify([old, next])
    },
  },
]
const CLEARED_APART =
  "Chromium often refuses the site's files after it, until the browser is started again"

function canRun({ run }: { readonly run: TestRun }, { name, clearsShared }: TabsCase): boolean {
  if (!clearsShared || !isOldChromium(run)) return true
  run.note(`"${name}" not run: this ${CLEARED_APART}`)
  return false
}
async function pageTabs(run: TestRun): Promise<void> {
  const all = CASES.map((one, at) => ({ ...one, volume: `t${at}` })).filter(
    ({ only }) => (only ?? run.plan.engine) === run.plan.engine,
  )
  const chosen = run.choose(shareOf(run, all))
  if (chosen.length === 0) return
  const site = await TestPage.open(run, Site.Calls, { ready: READY })
  for (const one of chosen) {
    if (!canRun({ run }, one)) continue
    const bench = new Bench(run, site, one.volume)
    await run.test(one.name, () => one.work(bench), { limitMs: LIMIT_MS })
    await bench.closeAll()
  }
}
const suite: Suite = {
  about: "Tabs that share a workspace through `joinWorkspace`",
  engines: BROWSERS,
  kernels: ONLY_NEW,
  parts: shares(2),
  limitMs: 5 * MINUTE_MS,
  when: When.Change,
  site: () => Site.Calls,
  run: pageTabs,
}
export default suite
