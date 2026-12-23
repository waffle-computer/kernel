/**
 * Two tabs of one workspace. The leading one ends in some way while its programs write and sync, and the other one must take
 * over with every record that a program was told is saved.
 */
import { guestsApart, USUAL } from "../runner/kernel-guests.ts"
import { When } from "../runner/names.ts"
import { kill } from "../runner/page.ts"
import { Site } from "../runner/sites.ts"
import { BROWSERS, MINUTE_MS, ONLY_NEW, type Suite } from "../runner/suite.ts"
import { type Tab, Tabs } from "../runner/tabs.ts"
import type { TestRun } from "../runner/test-run.ts"

const ROUNDS = 3
const LIMIT_MS = 90_000
const VOLUME = "work"
const PROGRAMS = 3
const TREE =
  "mkdir -p /tree /work; i=0; while [ $i -lt 20 ]; do echo $i >/tree/$i; i=$((i+1)); done"
/** Three programs write numbered records of 4 KiB and sync after each, and another one changes names all the time. */
const WRITE =
  "cd /work; for p in a b c; do files record rec$p 100000 >said$p & done; while :; do cp -r /tree t; rm -r t; done"

interface Leader {
  readonly tab: Tab
  /** The processes that came with it. */
  readonly processes: readonly number[]
}
/** Ways for the leading tab to end. */
const WAYS: Readonly<Record<string, (leader: Leader) => void>> = {
  "is closed": ({ tab }) => void tab.page.close(),
  /** Firefox runs all of these tabs in one process, so there is none to kill for one tab. */
  "loses its process": ({ processes }) => processes.forEach(kill),
  "is loaded again": ({ tab }) => void tab.page.reload().catch(() => undefined),
  "loses its disk's Worker": ({ tab }) => void tab.call("killDisk").catch(() => undefined),
  /** What a page that ends in good order does. */
  "says goodbye": ({ tab }) => void tab.call("close").catch(() => undefined),
}
async function openTab(tabs: Tabs): Promise<Leader> {
  const before = await tabs.pageProcesses()
  const tab = await tabs.open(VOLUME)
  const processes = (await tabs.pageProcesses()).filter((pid) => !before.includes(pid))
  return { tab, processes }
}
async function countsOf(tabs: Tabs, tab: Tab, verb: string): Promise<number[]> {
  const { out } = await tabs.sh(tab, `cd /work; for p in a b c; do files ${verb}$p; done`)
  return out.trim().split("\n").map(Number)
}
async function takeOver(run: TestRun, tabs: Tabs, end: (leader: Leader) => void): Promise<void> {
  const leader = await openTab(tabs)
  await tabs.until(leader.tab, "leading")
  await tabs.sh(leader.tab, TREE)
  const other = await openTab(tabs)
  await leader.tab.call("begin", WRITE)
  await Bun.sleep(300 + Math.random() * 500)
  // Through the other tab's view, as a person there would see it.
  const promised = await countsOf(tabs, other.tab, "said said")
  const from = performance.now()
  end(leader)
  if (leader.processes.length > 0 || end !== WAYS["loses its process"])
    await tabs.until(other.tab, "leading")
  const { out } = await tabs.sh(other.tab, "echo hello")
  run.log(`the other tab works after ${Math.round(performance.now() - from)} ms`)
  const kept = await countsOf(tabs, other.tab, "verify rec")
  tabs.check("the other tab has a shell", out === "hello\n", out)
  const isKept = kept.length === PROGRAMS && kept.every((count, i) => count >= promised[i]!)
  tabs.check("what was saved is there", isKept, { promised, kept })
  await leader.tab.page.close().catch(() => undefined)
  await tabs.until(other.tab, "leading")
  await tabs.sh(other.tab, "rm -rf /work/*")
}
async function takeover(run: TestRun): Promise<void> {
  const all = Object.entries(WAYS).flatMap(([way, end]) =>
    Array.from({ length: ROUNDS }, (_, i) => ({
      name: `the leading tab ${way}, round ${i + 1}`,
      end,
    })),
  )
  const chosen = run.choose(all)
  if (chosen.length === 0) return
  const tabs = await Tabs.open(run)
  for (const { name, end } of chosen)
    await run.test(name, () => tabs.run(() => takeOver(run, tabs, end)), { limitMs: LIMIT_MS })
}
const suite: Suite = {
  about: "The leading tab ends while its programs write, and another one takes over",
  engines: BROWSERS,
  kernels: ONLY_NEW,
  usesNewLibrary: true,
  parts: ["1/1"],
  limitMs: 8 * MINUTE_MS,
  when: When.Change,
  site: () => Site.Tabs,
  // This page asks for its programs itself.
  guests: () => guestsApart(...USUAL),
  run: takeover,
}
export default suite
