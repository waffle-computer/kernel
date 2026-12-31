/** Real tabs of a browser that share a workspace through `joinWorkspace`: who leads, and who goes on when a tab ends. */
import { join } from "node:path"
import { untilObserved } from "../../../testing/page-wait.ts"
import { guestOf } from "../runner/guests.ts"
import { kernelGuests } from "../runner/kernel-guests.ts"
import { Engine, When } from "../runner/names.ts"
import { TestPage } from "../runner/page.ts"
import { Site } from "../runner/sites.ts"
import { BROWSERS, MINUTE_MS, ONLY_NEW, shareOf, shares, type Suite } from "../runner/suite.ts"
import type { TestRun } from "../runner/test-run.ts"
import {
  Bench,
  isOldChromium,
  NOTHING_MS,
  STATE_MS,
  STILL_MS,
  type TabsCase,
  unlike,
} from "./page-tabs-bench.ts"
import { KEPT_CASES } from "./page-tabs-kept.ts"
import { NOTE_CASES } from "./page-tabs-notes.ts"
import { STOPPED_CASES } from "./page-tabs-stopped.ts"
import { TERMINAL_CASES } from "./page-tabs-terminals.ts"
import { emptyDisk, noteDiskUse } from "./site-disk.ts"

const READY = "shared"
const LIMIT_MS = MINUTE_MS
/** The first program of a system whose console is a shell. */
const FIRST = guestOf(join(import.meta.dir, "../page/api/boot/first.c"))

/** Longer than a tab that is seen again waits for its volume. */
const BUSY_MS = 5000
/** Somebody looks at another window for a moment. */
const GLANCE_MS = 600
/**
 * The first tab is hidden, and seen again after a moment. The other one stands still from before that until long after it, so it can't
 * have done anything with the files.
 */
const comesBackBeside =
  (isJoining: boolean) =>
  async (bench: Bench): Promise<string | undefined> => {
    const { volume } = bench
    const a = await bench.leader("a", true)
    await a.call("begin", "while :; do echo tick >>/work/ticks; sleep 0.05; done")
    await a.sh("while [ ! -e /work/ticks ]; do sleep 0.01; done")
    const b = await (isJoining ? bench.bare("b") : bench.open("b"))
    if (!isJoining) await b.until("follower")
    const stand = (): Promise<boolean> =>
      isJoining
        ? b.call("joinAndStandStill", volume, BUSY_MS)
        : b.call("standStill", volume, BUSY_MS)
    const hide = async (): Promise<void> => {
      await a.call("hide")
      await a.until("parked")
    }
    // One in line gets its turn while it stands still. One that joins looks while nobody has the files.
    if (isJoining) await hide()
    let isStill = true
    const standing = stand().then(() => void (isStill = false))
    await untilObserved(() => a.call("seesStill", volume), "a tab that stands still")
    if (!isJoining) await hide()
    await Bun.sleep(GLANCE_MS)
    await a.call("show")
    const { starts, story, error } = await a.until("leader", "follower", "ended")
    const wrong = unlike(
      [starts, story, error],
      [1, ["starting", "leader", "parked", "leader"], null],
    )
    if (wrong) return wrong
    const count = async (): Promise<number> => Number(await a.sh("wc -l </work/ticks"))
    const before = await count()
    await untilObserved(async () => (await count()) > before, "programs that go on")
    if (!isStill) return "the other tab had time by then"
    await a.call("wake", volume)
    await standing
    await b.until("follower")
    return undefined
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
    name: "a tab that is seen again has its files at once, though the page of the one in line stands still",
    needsThreads: true,
    work: comesBackBeside(false),
  },
  {
    name: "a tab that is seen again has its files at once, though the page of one that joins stands still",
    needsThreads: true,
    work: comesBackBeside(true),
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
      // A page that is closed waits at most 250 ms for its last save. This case is about the hidden tab and not about that limit.
      await b.sh("echo b >>/work/file; sync")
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
    name: "a late word of the last leader brings nobody back to it",
    async work(bench) {
      const a = await bench.leader("a")
      await a.call("publish", "from a")
      const b = await bench.open("b")
      await b.until("follower")
      // Hidden, so the other one goes on.
      const c = await bench.open("c", true)
      await c.until("follower")
      await c.call("hide")
      const word = await c.call("whoLeads", bench.volume)
      await a.close()
      await b.until("leader")
      // It says that it leads once more when its runtime is there. After the late word, that would hide the fault.
      await b.call("settled")
      await b.call("publish", "from b")
      const hears = async (state: string): Promise<boolean> => (await c.seen()).published === state
      await untilObserved(() => hears("from b"), "the next leader's state")
      await c.call("tellAll", bench.volume, word)
      await Bun.sleep(NOTHING_MS)
      const { now, published } = await c.seen()
      return unlike([now, published], ["follower", "from b"])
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
  const { engine } = run.plan
  const all = CASES.concat(TERMINAL_CASES, STOPPED_CASES, KEPT_CASES, NOTE_CASES)
    .map((one, at) => ({ ...one, volume: `t${at}` }))
    .filter(({ only = engine }) => only === engine)
    .filter(({ needsThreads }) => !needsThreads || engine !== Engine.Firefox)
  const chosen = run.choose(shareOf(run, all))
  for (const isPlain of [false, true])
    await casesIn(
      run,
      isPlain,
      chosen.filter((one) => (one.isPlain ?? false) === isPlain),
    )
}
async function casesIn(
  run: TestRun,
  isPlain: boolean,
  cases: readonly (TabsCase & { readonly volume: string })[],
): Promise<void> {
  if (cases.length === 0) return
  const site = await TestPage.open(run, Site.Calls, { ready: READY, isPlain })
  for (const one of cases) {
    if (!canRun({ run }, one)) continue
    const bench = new Bench(run, site, one.volume)
    await run.test(one.name, () => one.work(bench), { limitMs: LIMIT_MS, crashes: one.crashes })
    await bench.closeAll()
    // After a clear the browser may refuse this. Then the next case finds out what still works.
    await emptyDisk(site).catch(() => undefined)
  }
  await noteDiskUse(run, site)
}
const suite: Suite = {
  about: "Tabs that share a workspace through `joinWorkspace`",
  engines: BROWSERS,
  kernels: ONLY_NEW,
  parts: shares(2),
  limitMs: 5 * MINUTE_MS,
  when: When.Change,
  site: () => Site.Calls,
  guests: () => kernelGuests("term", "kilo").concat(FIRST),
  run: pageTabs,
}
export default suite
