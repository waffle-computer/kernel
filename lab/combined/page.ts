/** The page of the browser runners: one system at a time, and what only tests ask of it. */
import { pageKey } from "../isolation/page-key.ts"
import { whenOver } from "../../packages/waffle/kernel/page/over.ts"
import { System, type SystemOptions } from "../../packages/waffle/kernel/page/system.ts"
import { LANES } from "../../packages/waffle/kernel/lane/runners.ts"
import { P } from "./kernel/layout.ts"
import type { SlotCounts } from "../../packages/waffle/kernel/worker/slots.ts"
import { GUEST_NAMES } from "../../packages/waffle/tests/kernel/guest-names.ts"
import type { PartAnswer, PartRequest } from "./core/contract-worker.ts"
import { type StormPlan, storm } from "./storm.ts"
import { SuspendableLocks } from "./suspendable-locks.ts"

export * from "../../packages/waffle/kernel/page/system.ts"

let system: System | undefined
let locks: SuspendableLocks | undefined
let printed = ""
/** The system that runs now. */
export const current = (): System => system!
export const ops: Record<string, (...args: never[]) => Promise<unknown>> = {
  async boot(options: SystemOptions = {}) {
    await system?.stop()
    system = undefined
    const started = performance.now()
    locks = new SuspendableLocks()
    system = await System.boot({ guests: GUEST_NAMES, locks, onNeedsReload: ({ message }) => console.error(message), ...options })
    return performance.now() - started
  },
  async disk() {
    return system!.diskNumbers()
  },
  async workers() {
    return system!.remotes.size
  },
  /** How long each Worker took that was started because one was missing. */
  async added() {
    return system!.added
  },
  async pageKey() {
    return pageKey(system!.kernel)
  },
  /** An operation of another Worker than the first. */
  async on(number: number, op: string, ...args: unknown[]) {
    return system!.call(op, args, undefined, number)
  },
  async kill(number: number, mark: boolean) {
    return system!.kill(number, mark)
  },
  async start(number: number) {
    return system!.start(number)
  },
  /** Whether the page would notice that this Worker lives: its lock must be refused to the page. */
  async seesAlive(number: number) {
    return navigator.locks.request(system!.remotes.get(number)!.lockName, { ifAvailable: true }, (lock) => lock === null)
  },
  /** End a Worker, and suspend the page while it waits for proof. */
  async killSuspended(number: number, mark: boolean) {
    const kill = system!.kill(number, mark)
    locks!.suspend()
    return kill
  },
  async suspend() {
    locks!.suspend()
  },
  /** What the Workers found in kept instances, with the option `checked`, and how many they kept. */
  async leftovers() {
    const all = await Promise.all(Array.from(system!.remotes.keys()).filter((number) => number !== LANES).map((number) => system!.call<SlotCounts>("memories", [], undefined, number)))
    const sum = (what: "made" | "reused" | "dropped" | "checked"): number => all.reduce((total, counts) => total + counts[what], 0)
    return { made: sum("made"), reused: sum("reused"), dropped: sum("dropped"), checked: sum("checked"), wrong: all.flatMap(({ wrong }) => wrong) }
  },
  /** Where every Worker is, for one that does not answer. */
  async whereabouts() {
    return system!.whereabouts()
  },
  /** What the Rust core for tests has counted, a row per Worker. */
  async tallies() {
    return Promise.all(Array.from(system!.remotes.keys()).filter((number) => number !== LANES).map((number) => system!.call("tally", [], undefined, number)))
  },
  async sharedMemories() {
    return system!.sharedMemories()
  },
  async pageAudit() {
    return system!.audit()
  },
  async storm(plan: StormPlan) {
    return storm(system!, plan)
  },
  /** Run a script on the driver without waiting for it, and keep what it prints for `printed`. */
  async begin(script: string) {
    printed = ""
    void system!.call<{ status: number; err: string }>("stream", [["-c", script], "/work"], (text) => (printed += text)).then(
      ({ status, err }) => (printed += `status ${status} ${err}`),
      (error: unknown) => (printed += String(error)),
    )
  },
  async printed() {
    return printed
  },
  /** One part of the contract test for the calls in `core/`. */
  async contract(part: string) {
    const worker = new Worker("/contract-worker.js", { type: "module" })
    const request: PartRequest = { part, core: (globalThis as { labCore?: string }).labCore }
    const answer = await new Promise<PartAnswer>((resolve, reject) => {
      worker.onmessage = ({ data }: MessageEvent<PartAnswer>) => resolve(data)
      worker.onerror = (event) => reject(new Error(event.message))
      worker.postMessage(request)
    })
    worker.terminate()
    if ("error" in answer) throw new Error(answer.error)
    return answer
  },
  /** The Worker in which a process runs. */
  async workerOf(pid: number) {
    const { kernel } = system!
    return kernel.proc(kernel.find(pid), P.Worker)
  },
  /** Settled when a system with a process number 1 is over. */
  async over() {
    return whenOver(system!.kernel)
  },
  /** End the disk Worker in the middle of whatever it does. */
  async killDisk() {
    system!.disk!.terminate()
    await system!.diskLost
  },
}
Object.assign(globalThis, {
  lab: (op: string, ...args: unknown[]): Promise<unknown> => (ops[op] ? ops[op](...(args as never[])) : system!.call(op, args)),
})
