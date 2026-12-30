/** What the test script can do in a tab. */
import { GUEST_NAMES } from "../combined/guest-names.ts"
import { pageCore } from "../../packages/waffle/tests/kernel/hosts/page-core.ts"
import { playDisk } from "../faults/hold-disk.ts"
import { Head } from "../../packages/waffle/kernel/tables/store.ts"
import { MAX_WORKERS } from "../../packages/waffle/kernel/tables/layout.ts"
import { failForGood } from "../../packages/waffle/kernel/core-ts/files/src/shared/disk-state.ts"
import { isDirty, isSaved } from "../../packages/waffle/kernel/tables/disk.ts"
import { watchDevice } from "./device.ts"
import { filledPage, loseCommit } from "./lose-commit.ts"
import type { System } from "../../packages/waffle/kernel/page/system.ts"
import { Tab, type TabOptions, TabState } from "./tab.ts"

/** The number in the lock of a Worker that no tab ever starts, so nobody takes it for its own. */
const LAST_WORKER = MAX_WORKERS
/** A Worker whose program never waits gives no answer. */
const ANSWER_MS = 1000
const noAnswer = (): Promise<string> =>
  new Promise((resolve) => void setTimeout(resolve, ANSWER_MS, "no answer"))
let tab: Tab | undefined
const errors: string[] = []
const hasError = Promise.withResolvers<void>()
function onError(error: unknown): void {
  errors.push(String(error))
  hasError.resolve()
  console.error(error)
}
const began: Promise<string>[] = []
const openedAt = Date.now()
let holdDisk: (() => void) | undefined
/** What the tab goes through, and when. The runner shows it only with a case that is wrong, also when this page doesn't answer any more. */
async function tellSteps(opened: Tab): Promise<void> {
  for (let told = 0; ; await opened.change()) {
    const news = opened.story.slice(told)
    told = opened.story.length
    console.log([new Date().toISOString(), opened.id, opened.state].concat(news).join(" "))
  }
}
/** The page is left just when it has been busy for a while, so that its Workers wait for an answer of the browser. */
async function leaveBusy(busyMs: number) {
  const end = performance.now() + busyMs
  while (performance.now() < end);
  const isSaved = tab!.leave()
  return { isSaved, ms: Math.round(performance.now() - end) }
}
const run = (system: System, script: string): Promise<unknown> => system.call("sh", [script])

const ops: Record<string, (...args: never[]) => Promise<unknown>> = {
  /** Returns once this tab leads and has started, or sees another one that does. */
  async open(volume: string, options: TabOptions = {}) {
    const opened = await Tab.open(volume, { guests: GUEST_NAMES, ...pageCore, onError, ...options }, run)
    tab = opened
    void tellSteps(opened)
    // `followPage` does this for a page of a product. Here the script says when somebody looks.
    opened.setHidden(false)
    await Promise.race([opened.until(TabState.LEADING), opened.view.seen()])
    return { state: opened.state, ms: Date.now() - openedAt }
  },
  /** Hidden in the middle of its start, before it leads. */
  async openAndHide(volume: string, options: TabOptions = {}) {
    tab = await Tab.open(volume, { guests: GUEST_NAMES, ...pageCore, ...options }, run)
    void tellSteps(tab)
    await tab.until(TabState.STARTING)
    tab.setHidden(true)
    return tab.state
  },
  /** What `onError` was called with. */
  async errors() {
    return errors
  },
  /** The same, once there is something. */
  async firstErrors() {
    await hasError.promise
    return errors
  },
  loseCommit,
  /** Before this tab opens: its disk doesn't give the first page of the volume that has this byte everywhere. */
  async spoilPage(volume: string, value: number) {
    playDisk({ badByte: await filledPage(volume, value) })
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
    began.push(
      tab!.sh(script).then(
        (result) => `${script}: ${JSON.stringify(result)}`,
        (error: unknown) => `${script}: ${String(error)}`,
      ),
    )
  },
  /** The same in this tab's own system, also while another tab leads. */
  async beginHere(script: string) {
    began.push(
      run(tab!.system!, script).then(
        () => `${script}: ended`,
        (error: unknown) => `${script}: ${String(error)}`,
      ),
    )
  },
  async left() {
    return JSON.parse(localStorage.getItem(LEFT) ?? "null")
  },
  async diagnose() {
    const ended = await Promise.all(
      began.map((script) => Promise.race([script, Promise.resolve("still running")])),
    )
    return JSON.stringify({
      state: tab!.state,
      ended,
      where: tab!.system?.whereabouts().split("\n"),
      unsaved: tab!.system && (await ops.unsaved!()),
      worker: await Promise.race([tab!.system?.call("describe", []), noAnswer()]),
    })
  },
  async hidden(isHidden: boolean) {
    tab!.setHidden(isHidden)
  },
  async close() {
    return tab!.close()
  },
  leaveBusy,
  /** The same, with how long the device needed for a small save at most, all this time. */
  async leaveBusyOnDevice(busyMs: number) {
    const slowest = await watchDevice()
    const left = await leaveBusy(busyMs)
    return { ...left, deviceMs: Math.round(await slowest()) }
  },
  /** The store can't read its own tree any more, as after an error of the disk. */
  async failStore() {
    failForGood(tab!.system!.files.w)
  },
  /** What the next page in this tab would hear. */
  async note() {
    return Array.from({ length: sessionStorage.length }, (_, at) =>
      sessionStorage.getItem(sessionStorage.key(at)!),
    )
  },
  /** Is everything in the volume's file, and if not, why? */
  async unsaved() {
    const { w } = tab!.system!.files
    return { isSaved: isSaved(w), errno: w[Head.SYNC_ERRNO]!, full: w[Head.FULL]! }
  },
  /** Before this tab opens: `holdDisk` can stop its disk. */
  async playDisk() {
    holdDisk = playDisk()
  },
  /** From here on nothing gets to the disk any more. */
  async holdDisk() {
    holdDisk!()
  },
  /** End the disk Worker in the middle of whatever it does. */
  async killDisk() {
    tab!.system!.disk!.terminate()
  },
  /**
   * As if a program's Worker stood still for good in the middle of a change, so the disk Worker can't save any more. It saves
   * soon after every change, so `script` changes something again until that is not saved yet.
   */
  async standStill(script: string) {
    const { kernel, files } = tab!.system!
    const stopIfUnsaved = (): boolean => {
      const isUnsaved = isDirty(files.w)
      if (isUnsaved) Atomics.store(files.w, Head.LOCK, LAST_WORKER)
      return isUnsaved
    }
    do await tab!.sh(script)
    while (!(await kernel.whenTaken(stopIfUnsaved)))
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
  if (isSaved !== undefined)
    localStorage.setItem(
      LEFT,
      JSON.stringify({ ms: Math.round(performance.now() - from), isSaved }),
    )
})
addEventListener("pageshow", (event) => {
  if ((event as PageTransitionEvent).persisted) tab?.setHidden(false)
})
Object.assign(globalThis, {
  tabs: (op: string, ...args: unknown[]): Promise<unknown> => ops[op]!(...(args as never[])),
})
