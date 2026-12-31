/**
 * A thread holds a signal back for a while, again and again, with the fast call for that, and another Worker sends its process
 * that signal once. In the end the thread lets it in and goes to sleep, if the signal has a handler.
 */
import type { WorkerKernel } from "../../../../kernel/worker/task/binding.ts"
import { MaskChange } from "../../../../kernel/tables/process.ts"
import { MAX_WORKERS, P, Signal } from "../../../../kernel/tables/layout.ts"
import type { Context, Subject } from "../../threads.ts"
import { Called, CallWatch } from "../calls.ts"
import { nameOf } from "../names.ts"
import { setWorkerOf, sceneOf } from "../scene.ts"
import {
  AT,
  formatTables,
  type HasWords,
  PAGES_WORKER,
  processWord,
  rowOf,
  TABLES_BYTES,
  tablesFor,
  wordsOf,
} from "../tables.ts"
import { Seen } from "../../lock/watch.ts"
import { maskOf, type SignalCalls, signalCallsFor } from "./calls.ts"
import { type MaskPlan, N, Role, Saw } from "./plan.ts"
import { check } from "./rules.ts"

const SIGNAL = Signal.INT
/** The first row belongs to the page's own process. These are the process whose thread holds the signal back, and the one that sends. */
const [FIRST, OTHER] = [1, 2] as const
const FIRST_THREADS_WORKER = MAX_WORKERS - 2
const MODULE = 0

/** The row of the thread that holds the signal back. */
function holderOf(kernel: HasWords): number {
  for (let slot = 0; slot < AT.processes; slot++)
    if (
      slot !== FIRST &&
      processWord(kernel, slot, P.Home) === FIRST &&
      processWord(kernel, slot, P.Thread) > 1
    )
      return slot
  return FIRST
}

interface Program {
  readonly kernel: WorkerKernel
  readonly calls: SignalCalls
}
function programOf(context: Context<MaskPlan>, slotIn: (kernel: HasWords) => number): Program {
  const tables = tablesFor(context)
  const { kernel } = tables
  const slot = slotIn(kernel)
  const calls = signalCallsFor(tables, slot, processWord(kernel, slot, P.Home))
  return { kernel, calls }
}
function hold(context: Context<MaskPlan>): void {
  const { plan, note, pause } = context
  const { calls } = programOf(context, holderOf)
  const claim = (): boolean => {
    const signal = calls.claim()
    if (signal !== 0) note(N.HANDLES, signal)
    return signal !== 0
  }
  const handle = (): boolean => {
    if (!claim()) return false
    // It looks again after the handler, as a program does. The signal was sent once, so it must be gone.
    claim()
    return true
  }
  const isDone = (): boolean => calls.isOver() || handle()
  for (let round = 0; round < plan.rounds; round++) {
    for (let step = 0; step < plan.rests; step++) pause()
    note(N.BLOCKS, round)
    if (calls.change(MaskChange.Block, maskOf(SIGNAL), isDone)) return
    note(N.HOLDS, round)
    for (let look = 0; look < plan.looks; look++) if (isDone()) return
    note(N.LETS_IN, round)
    if (calls.change(MaskChange.Unblock, maskOf(SIGNAL), isDone) || isDone()) return
  }
  if (!plan.isCaught) return
  while (!handle()) calls.sleep()
}
function send(context: Context<MaskPlan>): void {
  const { plan, note, pause } = context
  const { kernel, calls } = programOf(context, () => OTHER)
  for (let step = 0; step < plan.after; step++) pause()
  note(N.SENT, calls.kill(processWord(kernel, FIRST, P.Pid), SIGNAL))
}

class MaskWatch extends CallWatch {
  override stored(address: number, old: number, now: number): void {
    super.stored(address, old, now)
    const slot = Math.floor((address - rowOf(0)) / P.WORDS)
    if (slot < 0 || slot >= AT.processes) return
    const field: P = address - rowOf(slot)
    if (field === P.Kill) this.watching.note(Saw.ENDS, slot, now)
    if (field === P.Pending || field === P.Shared) this.watching.note(Saw.WAITS, slot, now, field)
    if (field === P.Blocked) this.watching.note(Saw.MASKS, slot, now)
  }
}

export const subject: Subject<MaskPlan> = {
  sizes: [TABLES_BYTES],
  setUp([memory], { isSecond, isCaught }, alone) {
    formatTables(memory!)
    const scene = sceneOf(memory!, PAGES_WORKER, alone)
    const host = scene.host()
    const slot = scene.fork(host)
    setWorkerOf(memory!, slot, isSecond ? FIRST_THREADS_WORKER : Role.HOLDER)
    setWorkerOf(memory!, scene.fork(host), Role.SENDER)
    if (isCaught) scene.handles(slot, SIGNAL)
    if (!isSecond) return
    const second = sceneOf(memory!, Role.HOLDER, alone)
    second.begin()
    second.beginThread(slot, MODULE)
    scene.holdsBack(slot, maskOf(SIGNAL))
    scene.holdsBack(holderOf(wordsOf(memory!)), 0)
  },
  act: (context) => (context.me === (Role.HOLDER as number) ? hold(context) : send(context)),
  watch: (watching) => new MaskWatch(watching),
  check: (rules, { plan, memories: [memory], notes }) =>
    check(rules, notes, {
      ...plan,
      memory: memory!,
      signal: SIGNAL,
      row: holderOf(wordsOf(memory!)),
    }),
  nameOf: (_memory, address) => nameOf(address),
  noteOf: (kind) => N[kind] ?? Saw[kind] ?? Called[kind] ?? Seen[kind]!,
}
