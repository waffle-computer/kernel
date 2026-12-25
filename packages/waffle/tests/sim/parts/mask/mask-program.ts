/**
 * A thread holds a signal back for a while, again and again, with the fast call for that, and another Worker sends its process
 * that signal once. In the end the thread lets it in and goes to sleep, if the signal has a handler.
 */
import {
  type Kernel,
  MaskChange,
  MAX_WORKERS,
  P,
  PAGE_OWNER,
  Signal,
} from "../../../kernel/core.ts"
import { useRust } from "../../rust/core.ts"
import type { Context, Subject } from "../../threads.ts"
import { Called, CallWatch } from "../calls.ts"
import { nameOf } from "../names.ts"
import { runsIn, sceneOf } from "../scene.ts"
import {
  AT,
  formatTables,
  PAGES_WORKER,
  processWord,
  rowOf,
  TABLES_BYTES,
  tablesFor,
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
function holderOf(kernel: Kernel): number {
  for (let slot = 0; slot < AT.processes; slot++)
    if (
      slot !== FIRST &&
      processWord(kernel, slot, P.Home) === FIRST &&
      processWord(kernel, slot, P.Thread) > 1
    )
      return slot
  return FIRST
}
/** What a program that computes asks from time to time. */
const isOver = (kernel: Kernel, slot: number): boolean => processWord(kernel, slot, P.Kill) !== 0

interface Program {
  readonly kernel: Kernel
  readonly calls: SignalCalls
  /** Its row. */
  readonly slot: number
}
function programOf(
  { me, memories: [memory], wasm }: Context<MaskPlan>,
  slotIn: (kernel: Kernel) => number,
): Program {
  const tables = tablesFor(memory!, me)
  const { kernel } = tables
  const slot = slotIn(kernel)
  if (wasm) useRust(kernel, wasm)
  const calls = signalCallsFor(tables, slot, processWord(kernel, slot, P.Home), wasm !== undefined)
  return { kernel, calls, slot }
}
function hold(context: Context<MaskPlan>): void {
  const { plan, note } = context
  const { kernel, calls, slot } = programOf(context, holderOf)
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
  for (let round = 0; round < plan.rounds; round++) {
    calls.change(MaskChange.Block, maskOf(SIGNAL))
    note(N.HOLDS, round)
    for (let look = 0; look < plan.looks; look++) if (isOver(kernel, slot) || handle()) return
    note(N.LETS_IN, round)
    calls.change(MaskChange.Unblock, maskOf(SIGNAL))
    if (isOver(kernel, slot) || handle()) return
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
    if (field === P.Pending || field === P.Shared) this.watching.note(Saw.WAITS, slot, now)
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
    runsIn(memory!, slot, isSecond ? FIRST_THREADS_WORKER : Role.HOLDER)
    runsIn(memory!, scene.fork(host), Role.SENDER)
    if (isCaught) scene.handles(slot, SIGNAL)
    if (!isSecond) return
    const second = sceneOf(memory!, Role.HOLDER, alone)
    second.begin()
    second.beginThread(slot, MODULE)
    scene.holdsBack(slot, maskOf(SIGNAL))
    scene.holdsBack(holderOf(tablesFor(memory!, PAGE_OWNER).kernel), 0)
  },
  act: (context) => (context.me === (Role.HOLDER as number) ? hold(context) : send(context)),
  watch: (watching) => new MaskWatch(watching),
  check: (rules, { plan, memories: [memory], notes }) =>
    check(rules, notes, {
      ...plan,
      memory: memory!,
      signal: SIGNAL,
      row: holderOf(tablesFor(memory!, PAGE_OWNER).kernel),
    }),
  nameOf: (_memory, address) => nameOf(address),
  noteOf: (kind) => N[kind] ?? Saw[kind] ?? Called[kind] ?? Seen[kind]!,
}
