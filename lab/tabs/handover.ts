/**
 * Two tabs of one workspace. The leading one ends in some way while its programs write and sync, and the other one must take
 * over with every record that a program was told is saved. Usage: bun handover.ts ENGINE ROUNDS [WAY...]
 * With TABS_MAIN, a checkout of the kernel, the same happens to today's runtime.
 */
import { type Engine, PAGE_PROCESS } from "./browser.ts"
import { type LabTab, openTabsLab } from "./lab.ts"
import type { Times } from "./tab.ts"

const [engine = "chromium", rounds = "4", ...only] = process.argv.slice(2) as [Engine?, string?, ...string[]]
const PROGRAMS = 3
const HANG_MS = 30_000
const VOLUME = "work"
/** Three programs write numbered records of 4 KiB and sync after each, and another one changes names all the time. */
const WRITE = "cd /work; for p in a b c; do files record rec$p 100000 >said$p & done; while :; do cp -r /tree t; rm -r t; done"
const MAIN = process.env.TABS_MAIN
const lab = await openTabsLab(engine, MAIN)

interface Shell { readonly out: string; readonly status: number }
const inTime = async <T>(what: string, work: Promise<T>): Promise<T> => {
  const done = await Promise.race([work.then((value) => ({ value })), Bun.sleep(HANG_MS)])
  if (!done) throw new Error(`HANG: ${what}`)
  return done.value
}
const sh = (tab: LabTab, script: string): Promise<Shell> => inTime(script, tab.call<Shell>("sh", script))
const counts = async (tab: LabTab, verb: string): Promise<number[]> => {
  const { out } = await sh(tab, `cd /work; for p in a b c; do files ${verb}$p; done`)
  return out.trim().split("\n").map(Number)
}
const own = new Map<LabTab, number[]>()
async function openTab(): Promise<LabTab> {
  const before = await lab.processes(PAGE_PROCESS[engine])
  const tab = await lab.open()
  own.set(tab, (await lab.processes(PAGE_PROCESS[engine])).filter((pid) => !before.includes(pid)))
  await inTime("open", tab.call("open", VOLUME))
  return tab
}

/** False if it was gone already. WebKit starts a page in one process and may go on in another. */
function endProcess(pid: number): boolean {
  try {
    return process.kill(pid, "SIGKILL")
  } catch {
    return false
  }
}

/** Ways for the leading tab to end. Each returns whether it did what its name says. */
const WAYS: Readonly<Record<string, (tab: LabTab) => boolean>> = {
  close(tab) {
    void tab.page.close()
    return true
  },
  kill: (tab) => own.get(tab)!.filter(endProcess).length > 0,
  reload(tab) {
    void tab.page.reload().catch(() => undefined)
    return true
  },
  disk(tab) {
    void tab.call("killDisk").catch(() => undefined)
    return true
  },
  /** What a page that ends in good order does. */
  goodbye(tab) {
    void tab.call("close").catch(() => undefined)
    return true
  },
}

/** What does not need the prototype's own operations. */
const PLAIN = ["close", "kill", "reload"]

let bad = 0
async function round(way: string, leader: LabTab, follower: LabTab): Promise<string> {
  await leader.call("begin", WRITE)
  await Bun.sleep(300 + Math.random() * 500)
  // Through the other tab's view, as a person there would see it. Today's view has terminals only, so there the leader is asked.
  const promised = await counts(MAIN ? leader : follower, "said said")
  const at = Date.now()
  if (!WAYS[way]!(leader)) {
    if (process.env.TABS_OWN_PROCESSES) bad++
    return "skipped: the tab has no process of its own"
  }
  await inTime("the other tab leads", follower.call("until", "leading"))
  const prompt = await sh(follower, "echo hello")
  const works = Date.now() - at
  const times = await follower.call<Times>("times")
  // A killed tab leaves nothing, and neither does main.
  const left = MAIN || way === "kill" ? undefined : await follower.call<unknown>("left")
  const kept = await counts(follower, "verify rec")
  const isKept = kept.length === PROGRAMS && kept.every((count, i) => count >= promised[i]!) && prompt.out === "hello\n"
  if (!isKept) bad++
  const step = (when: number | undefined): number | undefined => (when === undefined ? undefined : when - at)
  return `${isKept ? "kept" : "WRONG"} ${JSON.stringify({ promised, kept, lock: step(times.lock), open: step(times.open), mounted: step(times.mounted), mountMs: Math.round(times.mountMs ?? 0), booted: step(times.booted), works, left })}`
}

try {
  let leader = await openTab()
  const { out } = await sh(leader, "mkdir -p /tree /work; i=0; while [ $i -lt 20 ]; do echo $i >/tree/$i; i=$((i+1)); done; files record /tree/r 3")
  if (out !== "1\n2\n3\n") throw new Error(`the test programs don't run here: ${JSON.stringify(out)}`)
  let follower = await openTab()
  for (const way of only.length > 0 ? only : Object.keys(WAYS).filter((name) => !MAIN || PLAIN.includes(name))) {
    for (let i = 0; i < Number(rounds); i++) {
      console.log(engine, MAIN ? "main" : "lab", way, await round(way, leader, follower))
      await leader.page.close().catch(() => undefined)
      await inTime("the other tab leads", follower.call("until", "leading"))
      await sh(follower, "rm -rf /work/*")
      leader = follower
      follower = await openTab()
    }
  }
} catch (error) {
  bad++
  console.log(engine, "FAILED", String((error as Error).stack ?? error).slice(0, 1500))
}
console.log(engine, lab.version, bad ? `${bad} WRONG` : "ok")
await lab.close()
process.exit(bad ? 1 : 0)
