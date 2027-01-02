/** The page of the browser runners: one system at a time, and what only tests ask of it. */
import { countsOf } from "../../packages/waffle/tests/kernel/audit/counts.ts"
import { pageKey } from "../isolation/page-key.ts"
import { whenOver } from "../../packages/waffle/kernel/page/over.ts"
import { System, type SystemOptions } from "../../packages/waffle/kernel/page/system.ts"
import { Job, LANES, NONE, P, ProcState } from "../../packages/waffle/kernel/tables/layout.ts"
import type { SlotCounts } from "../../packages/waffle/kernel/worker/instances/slots.ts"
import { GUEST_NAMES } from "../../packages/waffle/tests/kernel/guest-names.ts"
import { type BehindLanes, putBehindLanes } from "../../packages/waffle/tests/kernel/hosts/lanes.ts"
import { ownLedger, pageCore } from "../../packages/waffle/tests/kernel/hosts/page-core.ts"
import { whereabouts } from "../../packages/waffle/tests/kernel/who-waits.ts"
import { type StormPlan, storm } from "./storm.ts"
import { SuspendableLocks } from "./suspendable-locks.ts"
import { auditSystem } from "../../packages/waffle/tests/kernel/audit/kernel.ts"

export * from "../../packages/waffle/kernel/page/system.ts"

type BootOptions = Partial<Omit<SystemOptions, "host">> & { readonly host?: SystemOptions["host"] & BehindLanes }
let system: System | undefined
let locks: SuspendableLocks | undefined
let printed = ""
/** Longer than any program needs to get into the queue. */
const QUEUED_WITHIN_MS = 5000
/** So many processes are there before any program. With the core in Rust the page has one for its files, and keeps it. */
let kept = 0
/** The system that runs now. */
export const current = (): System => system!
export const ops: Record<string, (...args: never[]) => Promise<unknown>> = {
  async boot({ host: { lanes, adapters, ...host } = {}, ...options }: BootOptions = {}) {
    await system?.stop()
    system = undefined
    const started = performance.now()
    locks = new SuspendableLocks()
    system = await System.boot({ guests: GUEST_NAMES, locks, onNeedsReload: ({ message }) => console.error(message), counted: ownLedger().counted, ...pageCore, ...options, host })
    kept = countsOf(system.kernel).processes
    await putBehindLanes(system, { lanes, adapters })
    return performance.now() - started
  },
  /** How many processes there are that have not been there since the start. */
  async processesLeft() {
    const { processes } = await system!.call<{ processes: number }>("counts", [])
    return processes - kept
  },
  async disk() {
    return system!.diskNumbers()
  },
  /** Those for programs that are there now. Numbers can be missing in between, because a Worker that rests for long ends. */
  async workerNumbers() {
    return Array.from(system!.remotes.keys()).filter((number) => number !== LANES)
  },
  /** How long each Worker took that was started because one was missing. */
  async added() {
    return system!.added
  },
  async pageKey() {
    return pageKey(system!)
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
  /** What the Workers found in kept instances, with the option `checked`, and how many they kept. One that still starts has none. */
  async leftovers() {
    const all = await Promise.all(Array.from(system!.remotes.values()).filter(({ works, number }) => works && number !== LANES).map(({ number }) => system!.call<SlotCounts>("memories", [], undefined, number)))
    const sum = (what: "made" | "reused" | "dropped" | "checked"): number => all.reduce((total, counts) => total + counts[what], 0)
    return { made: sum("made"), reused: sum("reused"), dropped: sum("dropped"), checked: sum("checked"), wrong: all.flatMap(({ wrong }) => wrong) }
  },
  /** Where every Worker is, for one that does not answer. */
  async whereabouts() {
    return whereabouts(system!)
  },
  async sharedMemories() {
    return system!.sharedMemories()
  },
  async pageAudit() {
    return auditSystem(current())
  },
  /** How many pages of 64 KiB count for the programs of all Workers together. */
  async memoryHeld() {
    return system!.kernel.memoryHeld()
  },
  async storm(plan: StormPlan) {
    return storm(system!, plan)
  },
  /** Run a script on the driver without waiting for it, and keep what it prints for `printed`. */
  async begin(script: string) {
    printed = ""
    void system!.call<{ status: number; err: string }>("stream", [script], (text) => (printed += text)).then(
      ({ status, err }) => (printed += `status ${status} ${err}`),
      (error: unknown) => (printed += String(error)),
    )
  },
  async printed() {
    return printed
  },
  /**
   * Like `begin`, and ends the Worker for lanes once that has put the program `name` into the queue. The message with what it has
   * compiled gets lost, as it does when the browser drops it with the Worker. False when nothing came into the queue.
   */
  async beginAndLose(script: string, name: string) {
    const { kernel, image, remotes } = system!
    const module = image.entries.findIndex((entry) => entry.name === name)
    const { worker } = remotes.get(LANES)!
    const receive = worker.onmessage!
    worker.onmessage = (event: MessageEvent<{ readonly compiled?: { readonly id: number } }>) => {
      if (event.data.compiled?.id !== module) receive.call(worker, event)
    }
    const isQueued = (_: unknown, slot: number): boolean => kernel.proc(slot, P.State) === ProcState.Ready && kernel.proc(slot, P.JobModule) === module
    const isThere = (): boolean => Array.from({ length: kernel.procHigh }, isQueued).includes(true)
    void ops.begin!(script as never)
    for (const end = performance.now() + QUEUED_WITHIN_MS; !isThere(); await new Promise((resolve) => setTimeout(resolve, 1))) if (performance.now() > end) return false
    await system!.kill(LANES, false)
    return true
  },
  /** How many Workers have nothing to do and can start the program `name`. */
  async freeFor(name: string) {
    const { kernel, image, remotes } = system!
    const module = image.entries.findIndex((entry) => entry.name === name)
    return Array.from(remotes.keys()).filter((number) => number !== LANES && kernel.isIdle(number, module, Job.Exec)).length
  },
  /** The Worker in which a process runs. NONE while it waits for one, and once it is over. */
  async workerOf(pid: number) {
    const { kernel } = system!
    const slot = kernel.find(pid)
    return slot === NONE ? NONE : kernel.proc(slot, P.Worker)
  },
  /** Settled when a system with a process number 1 is over. */
  async over() {
    // The page that asks never stops its system in another way.
    return whenOver(system!.kernel, { signal: new AbortController().signal })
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
