/** A shell of one tab in another one: what both see, what both type, its size and its end. */
import { untilObserved } from "../../../testing/page-wait.ts"
import type { Shown } from "../page/api/tabs/terminals/in-page.ts"
import { Engine } from "../runner/names.ts"
import {
  type Bench,
  NOTHING_MS,
  STATE_MS,
  STILL_MS,
  type Tab,
  type TabsCase,
  unlike,
} from "./page-tabs-bench.ts"

const PROMPT = "@> "
const [CTRL_C, CTRL_Q, CTRL_S] = ["\x03", "\x11", "\x13"]
const SHOW_CURSOR = "\x1b[?25h"
/** So much is kept of a terminal that no other tab has shown. */
const KEPT_BYTES = 64 * 1024
/** 150 KB, and 2 MB. 6 digits and a line end each. After an empty line, what is kept begins in the middle of a number. */
const SOME = "seq 100000 118000; echo"
const MUCH = "seq 100000 400000"
const END_OF_MUCH = "400000\r\n"
const SIZE = "term size 0"
/** Says the next one too. */
const NEXT_SIZE = "term size 1"

/** As a person does: Enter comes when the rest is on the screen. By then the terminal has the size of whoever types. */
export async function enter(tab: Tab, line: string): Promise<void> {
  await tab.call("typeText", line)
  await tab.call("sees", line)
  await tab.call("typeText", "\n")
}
let commands = 0
/** What a command prints. A mark of its own tells it from those that the other tab has typed. */
async function command(tab: Tab, line: string): Promise<string> {
  await enter(tab, `${line}; echo =$((${++commands}))=`)
  const mark = `=${commands}=\r\n`
  const seen = await tab.call("sees", mark)
  await tab.call("sees", PROMPT)
  return seen.slice(0, -mark.length).trim()
}
/** Two tabs and a shell of the first one, shown in both. */
export async function twoTabs(bench: Bench, isPhone = false): Promise<readonly [Tab, Tab]> {
  const a = await bench.leader("a")
  return [a, await secondTab(bench, a, isPhone)]
}
/** The same for a first tab that leads already. */
export async function secondTab(bench: Bench, a: Tab, isPhone = false): Promise<Tab> {
  await a.call("openShell")
  const b = await viewer(bench, "b", isPhone)
  await b.call("sees", PROMPT)
  return b
}
async function viewer(bench: Bench, name: string, isPhone = false): Promise<Tab> {
  const tab = await bench.open(name, isPhone)
  await tab.until("follower")
  await tab.call("showShell")
  return tab
}
/** Nothing when the second tab has drawn what the first one has, from some place on, and its screen started anew that often. */
async function same(a: Tab, b: Tab, resets = 1): Promise<string | undefined> {
  const look = () => Promise.all([a.call("shown"), b.call("shown")])
  const isSame = async (): Promise<boolean> => {
    const [one, two] = await look()
    return isEndOf(two, one)
  }
  await untilObserved(isSame, "both tabs see the same", STATE_MS).catch(() => {})
  const [one, two] = await look()
  if (!isEndOf(two, one))
    return `the first ends with ${lastOf(one)}, and the second with ${lastOf(two)}`
  return two.resets === resets ? undefined : `${two.resets} new screens, not ${resets}`
}
const isEndOf = (part: Shown, whole: Shown): boolean =>
  part.text !== "" && whole.text.endsWith(part.text)
const lastOf = ({ text }: Shown): string => JSON.stringify(text.slice(-80))

function restoresScreen(attached: boolean): TabsCase {
  return {
    name: attached
      ? "restore a full screen after falling behind"
      : "restore a full screen on a late join",
    async work(bench) {
      const a = await bench.leader("a")
      await a.call("openScreen")
      const before = attached ? undefined : await a.call("fillScreen", KEPT_BYTES)
      const b = await bench.open("b")
      await b.until("follower")
      if (attached) await b.call("readScreen")
      const full = before ?? (await a.call("fillScreen", 1024 * 1024))
      const first = unlike(await b.call("readScreen"), full)
      if (first) return first
      for (const action of ["clearScreen", "exitScreen"] as const) {
        const expected = await a.call(action)
        const mismatch = unlike(await b.call("readScreen"), expected)
        if (mismatch) return mismatch
      }
      return undefined
    },
  }
}

export const TERMINAL_CASES: readonly TabsCase[] = [
  restoresScreen(false),
  restoresScreen(true),
  {
    name: "a shell is the same in two tabs, and both type into it",
    async work(bench) {
      const a = await bench.leader("a")
      await a.call("openShell")
      await command(a, "seq 1 2000")
      const b = await viewer(bench, "b")
      await b.call("sees", "2000\r\n")
      const before = await same(a, b)
      await b.call("sees", PROMPT)
      await command(a, "echo one >/work/file")
      await command(b, "echo two >>/work/file")
      const c = await viewer(bench, "c")
      await c.call("sees", "two >>")
      const file = await command(b, "cat /work/file")
      return before ?? (await same(a, b)) ?? (await same(a, c)) ?? unlike(file, "one\r\ntwo")
    },
  },
  {
    name: "a tab that comes late sees the end of a long output, from the start of a line on",
    async work(bench) {
      const a = await bench.leader("a")
      await a.call("openShell")
      await command(a, SOME)
      const b = await viewer(bench, "b")
      await b.call("sees", "118000\r\n")
      const { text } = await b.call("shown")
      const isWhole = /^\d{6}\r\n/.test(text)
      const isAll = text.length <= KEPT_BYTES && text.length > KEPT_BYTES - 20
      return (await same(a, b)) ?? unlike([isWhole, isAll], [true, true])
    },
  },
  {
    name: "an editor looks the same in both tabs, also in one that comes while it runs",
    async work(bench) {
      const a = await bench.leader("a")
      await a.call("openShell")
      await enter(a, "kilo /work/note")
      await a.call("sees", "HELP")
      await a.call("typeText", "from the first")
      await a.call("sees", "first")
      const b = await viewer(bench, "b")
      await b.call("sees", "first")
      const drawn = await same(a, b)
      for (const key of [" ", "a", "n", "d"]) {
        await b.call("typeText", key)
        await b.call("sees", SHOW_CURSOR)
      }
      await b.call("typeText", CTRL_S)
      await a.call("sees", "bytes written on disk")
      await b.call("typeText", CTRL_Q)
      await b.call("sees", PROMPT)
      const note = await command(b, "cat /work/note")
      return drawn ?? (await same(a, b)) ?? unlike(note, "from the first and")
    },
  },
  {
    name: "the tab that typed last decides the size, until it is closed",
    async work(bench) {
      const [a, b] = await twoTabs(bench)
      await b.call("resize", 100, 30)
      const said = [await command(a, SIZE), await command(b, SIZE), await command(a, SIZE)]
      await enter(b, NEXT_SIZE)
      await a.call("sees", "size 30 100\r\n")
      await b.close()
      await a.call("sees", "size 24 80\r\n")
      return unlike(said, ["size 24 80", "size 30 100", "size 24 80"])
    },
  },
  {
    name: "a tab that crashes gives the size back too",
    only: Engine.Chromium,
    crashes: true,
    async work(bench) {
      const [a, b] = await twoTabs(bench)
      await b.call("resize", 100, 30)
      await enter(b, NEXT_SIZE)
      await a.call("sees", "size 30 100\r\n")
      const tools = await bench.site.context.newCDPSession(b.page)
      // It never answers.
      void tools.send("Page.crash").catch(() => {})
      await a.call("sees", "size 24 80\r\n")
      return undefined
    },
  },
  {
    name: "Ctrl-C in the second tab ends a program of the first one that prints without a pause",
    async work(bench) {
      const [a, b] = await twoTabs(bench)
      await enter(a, "while :; do echo 0123456789012345678901234567890123456789; done")
      await b.call("sees", "0123456789\r\n")
      await Bun.sleep(NOTHING_MS)
      await b.call("typeText", CTRL_C)
      await b.call("sees", PROMPT)
      const said = await command(b, "echo ended")
      const { resets } = await b.call("shown")
      return (await same(a, b, resets)) ?? unlike(said, "ended")
    },
  },
  {
    name: "a shell that is left ends in both tabs, after its last words",
    async work(bench) {
      const [a, b] = await twoTabs(bench)
      await enter(b, "echo goodbye; exit")
      for (const tab of [a, b])
        await untilObserved(async () => (await tab.call("shown")).isOver, "its end", STATE_MS)
      const { text } = await b.call("shown")
      return (await same(a, b)) ?? unlike(text.includes("goodbye\r\n"), true)
    },
  },
  {
    name: "a tab that stands still holds nobody up, and has the end afterwards",
    needsThreads: true,
    async work(bench) {
      const [a, b] = await twoTabs(bench)
      // In WebKit a tab that stands still doesn't see the cookie that should wake it.
      const isWoken = bench.run.plan.engine === Engine.Chromium
      const standing = b.call("standStill", bench.volume, isWoken ? STATE_MS : STILL_MS)
      // Until then it still shows what comes.
      await untilObserved(() => a.call("seesStill", bench.volume), "a tab that is stuck", STATE_MS)
      const isFirst = await Promise.race([
        command(a, MUCH).then(() => true),
        standing.then(() => false),
      ])
      await a.call("wake", bench.volume)
      await standing
      if (!isFirst) return "the first tab waited for this one"
      await b.call("sees", END_OF_MUCH)
      return same(a, b, 2)
    },
  },
  {
    name: "a hidden tab goes on where it was, or starts anew when that is too long ago",
    async work(bench) {
      const [a, b] = await twoTabs(bench, true)
      await b.call("hide")
      await command(a, SOME)
      const { text } = await b.call("shown")
      await b.call("show")
      await b.call("sees", "118000\r\n")
      const soon = await same(a, b)
      await b.call("hide")
      await command(a, MUCH)
      await b.call("show")
      await b.call("sees", END_OF_MUCH)
      return soon ?? (await same(a, b, 2)) ?? unlike(text.includes("118000\r\n"), false)
    },
  },
  {
    name: "the terminals end with their tab, and the next one opens its own",
    async work(bench) {
      const [a, b] = await twoTabs(bench)
      await command(b, "echo kept >/work/file; sync")
      await a.close()
      await b.until("leader")
      const { isOver } = await b.call("shown")
      const count = await b.call("terminals")
      await b.call("openShell")
      return unlike([isOver, count, await command(b, "cat /work/file")], [true, 0, "kept"])
    },
  },
  {
    name: "both tabs type on after WebKit's network process was started anew",
    only: Engine.WebKit,
    async work(bench) {
      const [a, b] = await twoTabs(bench)
      const [pid] = await bench.networkProcesses()
      if (pid === undefined) return "there is no network process"
      process.kill(pid, "SIGKILL")
      await Bun.sleep(NOTHING_MS)
      // Its lock was gone for a moment, so it may have a new view.
      await untilObserved(async () => (await b.call("terminals")) === 1, "a terminal", STATE_MS)
      if ((await b.call("shown")).isOver) await b.call("showShell")
      const said = [await command(b, "echo two"), await command(a, "echo one")]
      const { resets } = await b.call("shown")
      return (await same(a, b, resets)) ?? unlike(said, ["two", "one"])
    },
  },
]
