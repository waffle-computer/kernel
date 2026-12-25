/**
 * A thread holds a signal back for a while, again and again, with the fast call for that, and another Worker sends its process
 * that signal once. In the end the thread lets it in and goes to sleep, if the signal has a handler.
 */
import {
  Disposition,
  Kernel,
  MaskChange,
  MAX_WORKERS,
  NONE,
  P,
  PAGE_OWNER,
  Job,
  Signal,
} from "../../../kernel/core.ts"
import type { Context, Subject } from "../../threads.ts"
import { Called, CallWatch } from "../calls.ts"
import { nameOf } from "../names.ts"
import {
  AT,
  fastCallsOf,
  formatTables,
  PAGES_WORKER,
  rowOf,
  TABLES_BYTES,
  tablesFor,
  untilWoken,
} from "../tables.ts"
import { Seen } from "../../lock/watch.ts"
import { type MaskPlan, N, Role, Saw } from "./plan.ts"
import { check } from "./rules.ts"

const SIGNAL = Signal.INT
/** The first row belongs to the page's own process. */
const FIRST = 1
const FIRST_THREADS_WORKER = MAX_WORKERS - 2
const MODULE = 0
/** The mask that the thread asks for, in its memory. A program has signal 1 at bit 0. */
const SET_AT = 8
const MEMORY_BYTES = 16

/** The row of the thread that holds the signal back. */
function holderOf(kernel: Kernel): number {
  for (let slot = 0; slot < AT.processes; slot++)
    if (slot !== FIRST && kernel.proc(slot, P.Home) === FIRST && kernel.proc(slot, P.Thread) > 1)
      return slot
  return FIRST
}
/** What a program that computes asks from time to time. */
const isOver = (kernel: Kernel, slot: number): boolean => kernel.proc(slot, P.Kill) !== 0

function hold({ plan, memories: [memory], note }: Context<MaskPlan>): void {
  const tables = tablesFor(memory!, Role.HOLDER)
  const { kernel } = tables
  const slot = holderOf(kernel)
  const { mask, quickMask } = fastCallsOf(tables)
  const view = new DataView(new ArrayBuffer(MEMORY_BYTES))
  view.setInt32(SET_AT, 1 << (SIGNAL - 1), true)
  // As the import does it.
  const change = (how: MaskChange): void => {
    if (quickMask(slot, FIRST, view, MEMORY_BYTES, how, SET_AT, 0) === 0) return
    mask(slot, view, MEMORY_BYTES, how, SET_AT, 0)
  }
  const claim = (): boolean => {
    const signal = kernel.deliverable(slot) ? kernel.claimSignal(slot) : 0
    if (signal !== 0) note(N.HANDLES, signal)
    return signal !== 0
  }
  const handle = (): boolean => {
    if (!claim()) return false
    // It looks again after the handler, as a program does. The signal was sent once, so it must be gone.
    claim()
    return true
  }
  for (let round = 0; round < plan.rounds; round++) {
    change(MaskChange.Block)
    note(N.HOLDS, round)
    for (let look = 0; look < plan.looks; look++) if (isOver(kernel, slot) || handle()) return
    note(N.LETS_IN, round)
    change(MaskChange.Unblock)
    if (isOver(kernel, slot) || handle()) return
  }
  if (!plan.isCaught) return
  // It sleeps without the lock, as `nanosleep` does.
  while (!handle()) {
    kernel.blockUntil(slot)
    if (!kernel.deliverable(slot)) untilWoken(kernel, slot)
  }
}
function send({ plan, memories: [memory], note, pause }: Context<MaskPlan>): void {
  const kernel = new Kernel(memory!, AT, Role.SENDER)
  for (let step = 0; step < plan.after; step++) pause()
  note(N.SENT, kernel.kill(kernel.proc(FIRST, P.Pid), SIGNAL))
}

function addThread(memory: SharedArrayBuffer): void {
  const { kernel } = tablesFor(memory, Role.HOLDER)
  kernel.begin()
  kernel.addModule(MODULE, Job.Exec)
  if (kernel.spawnThread(FIRST, MODULE, 0) < 0) throw new Error("no second thread")
  const thread = kernel.nextJob()
  if (thread === NONE) throw new Error("nobody begins the second thread")
  kernel.finishJob(thread)
}

class MaskWatch extends CallWatch {
  override changed(address: number, old: number, now: number): void {
    super.changed(address, old, now)
    this.stored(address, old, now)
  }
  stored(address: number, _old: number, now: number): void {
    const slot = Math.floor((address - rowOf(0)) / P.WORDS)
    if (slot < 0 || slot >= AT.processes) return
    const field: P = address - rowOf(slot)
    if (field === P.Kill) this.watching.note(Saw.ENDS, slot, now)
    if (field === P.Pending || field === P.Shared) this.watching.note(Saw.WAITS, slot, now)
    if (field === P.Blocked) this.watching.note(Saw.MASKS, slot, now)
  }
}

export const subject: Subject<MaskPlan> = {
  sizes: [TABLES_BYTES],
  setUp([memory], { isSecond, isCaught }) {
    formatTables(memory!)
    const { kernel } = tablesFor(memory!, PAGE_OWNER)
    const slot = kernel.fork(kernel.createHost(PAGES_WORKER))
    kernel.setProc(slot, P.Worker, isSecond ? FIRST_THREADS_WORKER : Role.HOLDER)
    if (isCaught) kernel.dispose(slot, SIGNAL, Disposition.Handle, false)
    if (!isSecond) return
    addThread(memory!)
    kernel.changeMask(slot, MaskChange.Set, 1 << SIGNAL)
    kernel.changeMask(holderOf(kernel), MaskChange.Set, 0)
  },
  act: (context) => (context.me === (Role.HOLDER as number) ? hold(context) : send(context)),
  watch: (watching) => new MaskWatch(watching),
  check: (rules, { plan, memories: [memory], notes }) =>
    check(rules, notes, {
      ...plan,
      memory: memory!,
      signal: SIGNAL,
      row: holderOf(new Kernel(memory!, AT, PAGE_OWNER)),
    }),
  nameOf: (_memory, address) => nameOf(address),
  noteOf: (kind) => N[kind] ?? Saw[kind] ?? Called[kind] ?? Seen[kind]!,
}
