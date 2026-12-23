/** What the test script can do in a tab. */
import { GUEST_NAMES } from "../combined/guest-names.ts"
import { MAX_WORKERS } from "../../packages/waffle/kernel/core-ts/combined/kernel/layout.ts"
import { Head } from "../../packages/waffle/kernel/core-ts/files/src/shared/layout.ts"
import { Tab, type TabOptions, TabState } from "./tab.ts"

/** The number in the lock of a Worker that no tab ever starts, so nobody takes it for its own. */
const LAST_WORKER = MAX_WORKERS
let tab: Tab | undefined
const began: Promise<string>[] = []
const openedAt = Date.now()
const ops: Record<string, (...args: never[]) => Promise<unknown>> = {
  /** Returns once this tab leads and has started, or sees another one that does. */
  async open(volume: string, options: TabOptions = {}) {
    const opened = await Tab.open(volume, { guests: GUEST_NAMES, ...options })
    tab = opened
    await Promise.race([opened.until(TabState.LEADING), opened.view.seen()])
    return { state: opened.state, ms: Date.now() - openedAt }
  },
  async until(...states: TabState[]) {
    return tab!.until(...states)
  },
  async times() {
    return tab!.times
  },
  async state() {
    return { state: tab!.state, story: tab!.story, leader: tab!.view.leader, id: tab!.id }
  },
  async sh(script: string) {
    return tab!.sh(script)
  },
  /** Start a script here and do not wait. `diagnose` can say later how it ended. */
  async begin(script: string) {
    began.push(tab!.sh(script).then((result) => `${script}: ${JSON.stringify(result)}`, (error: unknown) => `${script}: ${String(error)}`))
  },
  async left() {
    return JSON.parse(localStorage.getItem(LEFT) ?? "null")
  },
  async diagnose() {
    const ended = await Promise.all(began.map((script) => Promise.race([script, Promise.resolve("still running")])))
    return JSON.stringify({ state: tab!.state, ended, where: tab!.system?.whereabouts().split("\n"), worker: await tab!.system?.call("describe", []) })
  },
  async hidden(isHidden: boolean) {
    tab!.setHidden(isHidden)
  },
  async close() {
    await tab!.close()
  },
  /** End the disk Worker in the middle of whatever it does. */
  async killDisk() {
    tab!.system!.disk!.terminate()
  },
  /** As if a program's Worker stood still for good in the middle of a change. */
  async standStill() {
    const { kernel, files } = tab!.system!
    await kernel.whenTaken(() => Atomics.store(files.w, Head.LOCK, LAST_WORKER))
  },
  async numbers() {
    return tab!.system!.diskNumbers()
  },
}
/** How long the last tab stayed for its last commit, for the next one to read. */
const LEFT = "left"
addEventListener("pagehide", () => {
  const from = performance.now()
  const isSaved = tab?.leave()
  if (isSaved !== undefined) localStorage.setItem(LEFT, JSON.stringify({ ms: Math.round(performance.now() - from), isSaved }))
})
addEventListener("pageshow", (event) => {
  if ((event as PageTransitionEvent).persisted) tab?.setHidden(false)
})
Object.assign(globalThis, { tabs: (op: string, ...args: unknown[]): Promise<unknown> => ops[op]!(...(args as never[])) })
