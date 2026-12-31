/** One Worker does what `fork` of the C library does around its call, for the parent and for the child. The other one sends the signal. */
import type { WorkerInRust } from "../../../../kernel/core/host/worker-in-rust.ts"
import { P, ProcState, Signal } from "../../../../kernel/tables/layout.ts"
import { ProgramInRust } from "../../rust/program.ts"
import { SceneInRust } from "../../rust/scene.ts"
import { Seen } from "../../lock/watch.ts"
import type { Context, Subject } from "../../threads.ts"
import { Called, CallWatch } from "../calls.ts"
import { maskOf, type SignalCalls, signalCallsFor } from "../mask/calls.ts"
import { nameOf } from "../names.ts"
import { setWorkerOf } from "../scene.ts"
import {
  AT,
  formatTables,
  PAGES_WORKER,
  processWord,
  rowOf,
  TABLES_BYTES,
  tablesFor,
} from "../tables.ts"
import { type ForkPlan, N, Role, Saw, Treats } from "./plan.ts"
import { check, isContinued, signalOf } from "./rules.ts"

/** The first row belongs to the page's own process. */
const [PARENT, OTHER] = [1, 2] as const
const [BEGINS, ENDS] = [true, false] as const
/** A child that leads a group. */
const APART = { beginsSession: false, group: 0, mask: undefined, defaults: 0 } as const

const ONLY_RUST = "only the core in Rust gives these signals to a child"
function kernelOf(context: Context<ForkPlan>): WorkerInRust {
  const { kernel, files } = tablesFor(context)
  if (files) throw new Error(ONLY_RUST)
  return kernel
}

class Household extends SceneInRust {
  leadsGroup(slot: number): void {
    this.works(this.calls.setpgid(this.core.caller(slot), 0, 0))
  }
}

class Forker {
  private readonly kernel: WorkerInRust
  private readonly calls: SignalCalls
  constructor(private readonly context: Context<ForkPlan>) {
    this.kernel = kernelOf(context)
    this.calls = signalCallsFor({ kernel: this.kernel }, PARENT, PARENT)
  }
  run(): void {
    const { calls, context, kernel } = this
    const { pause, plan } = context
    for (let step = 0; step < plan.rests; step++) pause()
    // The import does both. The signal may come between them.
    let isHandled = this.handles(PARENT, calls)
    const child = plan.isApart ? this.spawns() : this.forks()
    if (plan.treats !== Treats.HANDLES) return
    while (!isHandled) {
      isHandled = this.handles(PARENT, calls)
      if (!isHandled) calls.sleep()
    }
    // One change sends it to both, so by now the child has it too.
    const inChild = signalCallsFor({ kernel }, child, child)
    while (this.handles(child, inChild)) continue
    this.handles(PARENT, calls)
  }
  private spawns(): number {
    const child = this.kernel.changes.spawnChild(PARENT, APART)
    this.context.note(N.FORKED, child)
    return child
  }
  private forks(): number {
    const { context, kernel } = this
    kernel.changes.critical(PARENT, BEGINS)
    const child = kernel.changes.fork(PARENT)!
    context.note(N.FORKED, child)
    kernel.changes.critical(PARENT, ENDS)
    if (child > 0) kernel.changes.critical(child, ENDS)
    return child
  }
  private handles(slot: number, calls: SignalCalls): boolean {
    if (this.context.plan.treats !== Treats.HANDLES || calls.claim() === 0) return false
    this.context.note(N.HANDLES, slot)
    return true
  }
}
function send(context: Context<ForkPlan>): void {
  const { plan, note, pause } = context
  const kernel = kernelOf(context)
  const sender = new ProgramInRust(kernel, OTHER)
  for (let step = 0; step < plan.after; step++) pause()
  const pid = processWord(kernel, PARENT, P.Pid)
  for (const signal of isContinued(plan) ? [Signal.STOP, Signal.CONT] : [signalOf(plan)])
    note(N.SENT, plan.isAlone ? sender.kill(pid, signal) : sender.killGroup(pid, signal))
}

const COMES: ReadonlySet<P> = new Set([P.Kill, P.Stopped, P.Shared])
class ForkWatch extends CallWatch {
  override stored(address: number, old: number, now: number): void {
    super.stored(address, old, now)
    const slot = Math.floor((address - rowOf(0)) / P.WORDS)
    if (slot < 0 || slot >= AT.processes) return
    const field: P = address - rowOf(slot)
    if (field === P.Critical) this.watching.note(Saw.INSIDE, slot, now)
    if (COMES.has(field) && now !== 0) this.watching.note(Saw.COMES, slot)
    if (field === P.State && now === ProcState.Running) this.watching.note(Saw.BORN, slot)
  }
}

export const subject: Subject<ForkPlan> = {
  sizes: [TABLES_BYTES],
  setUp([memory], plan, alone) {
    if (!alone) throw new Error(ONLY_RUST)
    formatTables(memory!)
    const scene = new Household(PAGES_WORKER, alone)
    const host = scene.host()
    for (const [slot, role] of [
      [PARENT, Role.FORKER],
      [OTHER, Role.SENDER],
    ] as const) {
      if (scene.fork(host) !== slot) throw new Error("unexpected row of a child")
      setWorkerOf(memory!, slot, role)
    }
    scene.leadsGroup(PARENT)
    if (plan.treats === Treats.HANDLES) scene.handles(PARENT, signalOf(plan))
    if (plan.treats === Treats.HOLDS_BACK) scene.holdsBack(PARENT, maskOf(signalOf(plan)))
  },
  act: (context) =>
    context.me === (Role.FORKER as number) ? new Forker(context).run() : send(context),
  watch: (watching) => new ForkWatch(watching),
  check: (rules, { plan, memories: [memory], notes }) =>
    check(rules, notes, plan, { memory: memory!, parent: PARENT }),
  nameOf: (_memory, address) => nameOf(address),
  noteOf: (kind) => N[kind] ?? Saw[kind] ?? Called[kind] ?? Seen[kind]!,
}
