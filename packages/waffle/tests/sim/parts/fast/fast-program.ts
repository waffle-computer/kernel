/**
 * Several Workers copy and close a descriptor with the calls that take the lock by themselves, and the page tells one of them to
 * stop. That one may win the lock once more after it was marked. Then whoever waits can take the lock over at any time, and the
 * one that stops has to leave it alone.
 */
import { Undertaker } from "../../../../kernel/page/burial.ts"
import {
  Condemned,
  Head,
  type Kernel,
  KernelRows,
  P,
  PAGE_OWNER,
  ProcState,
} from "../../../kernel/core.ts"
import { useRust, useRustInPage } from "../../rust/core.ts"
import type { Context, Subject } from "../../threads.ts"
import { tidy } from "../../lock/tidy.ts"
import { Seen } from "../../lock/watch.ts"
import { Called, CallWatch } from "../calls.ts"
import { nameOf } from "../names.ts"
import { setWorkerOf, sceneOf } from "../scene.ts"
import {
  AT,
  fileOf,
  formatTables,
  PAGES_WORKER,
  processWord,
  rowOf,
  type Tables,
  TABLES_BYTES,
  tablesFor,
  tablesForPage,
} from "../tables.ts"
import { fastCallsFor } from "./calls.ts"
import {
  COPY,
  type FastPlan,
  N,
  pageOf,
  PAGES_ROW,
  PIPE,
  rowOfWorker,
  Saw,
  VICTIM,
} from "./plan.ts"
import { check, type Process } from "./rules.ts"

/** As in `System`. */
const LAST_LOCK_MS = 1_000

function tidied(kernel: Kernel, context: Context<FastPlan>): boolean {
  const { plan, note } = context
  if (plan.asks) note(N.ASKS)
  const isTidy = tidy(kernel, context)
  if (isTidy) note(N.TIDIED)
  return isTidy
}
/** The calls of one round, which break down somewhere. Then the program closes the copy, if there is one, and makes them again. */
function cutRound(
  kernel: Kernel,
  round: () => void,
  close: () => void,
  context: Context<FastPlan>,
): void {
  const { cutOff, wasCutOff, wasEnded, plan } = context
  const { steps, again } = plan.cut!
  cutOff(steps)
  try {
    round()
  } catch (error) {
    if (!wasCutOff(error) || wasEnded(error)) throw error
    if (again !== undefined) cutOff(again)
    const isTidy = tidied(kernel, context)
    cutOff(Infinity)
    if (plan.asks) kernel.heed()
    // The host ends the process then. That finds the lock still taken by this very Worker, and repairs what is left.
    if (!isTidy) kernel.awaitLock()
  } finally {
    cutOff(Infinity)
  }
  close()
  round()
}
function work(context: Context<FastPlan>): void {
  const { me, plan, memories, note, atRisk, wasEnded, wasm } = context
  const tables = tablesFor(memories[0]!, me)
  const { kernel, files } = tables
  kernel.mutex.chaos = files.lock.chaos = atRisk
  if (wasm) useRust(kernel, wasm)
  const calls = fastCallsFor(tables, rowOfWorker(me), wasm !== undefined)
  const closeCopy = (): number => calls.close(COPY)
  const round = (): void => {
    note(N.COPIED, calls.dup(PIPE, COPY))
    note(N.CLOSED, closeCopy())
    if (plan.isMixed) kernel.awaitLock()
  }
  try {
    for (let time = 0; time < plan.times; time++) {
      if (plan.cut?.worker === me && plan.cut.round === time)
        cutRound(kernel, round, closeCopy, context)
      else round()
    }
  } catch (error) {
    const isTold = error instanceof Condemned
    if (!isTold && !wasEnded(error)) throw error
    if (isTold) note(N.STOPPED)
    // This comes after every error, also after the one that tells this Worker to stop.
    tidied(kernel, context)
  }
}
/** As `System.stop` does it. The change takes the lock by itself. The Workers may still be there when the page takes it once more. */
async function giveUp({ kernel, files }: Tables, context: Context<FastPlan>): Promise<void> {
  const { plan, note, terminate } = context
  const dismiss = (): true => {
    kernel.dismissAll()
    note(N.GIVEN_UP)
    return true
  }
  const isWhole = await kernel.whenFree(dismiss, LAST_LOCK_MS)
  for (let worker = 0; worker < plan.workers; worker++) terminate(worker, plan.goesOn)
  if (isWhole) await files.reapLater()
}
async function endThem(context: Context<FastPlan>): Promise<void> {
  const { plan, memories, note, terminate, gone, beMainThread, pause, atRisk, wasm } = context
  beMainThread()
  const tables = tablesForPage(memories[0]!)
  const { kernel, files } = tables
  kernel.mutex.chaos = files.lock.chaos = atRisk
  if (wasm) useRustInPage(kernel, wasm)
  for (let step = 0; step < plan.after; step++) pause()
  if (plan.givesUp) return giveUp(tables, context)
  const worker = { terminate: () => terminate(VICTIM, plan.goesOn) } as unknown as Worker
  const target = { worker, number: VICTIM, gone: gone(VICTIM) }
  const { undone } = await new Undertaker(kernel, files).condemn(target)
  note(N.BURIED, undone)
}

const NOTED = AT.base + Head.UNDO
class FastWatch extends CallWatch {
  override stored(address: number, old: number, now: number): void {
    super.stored(address, old, now)
    if (address === NOTED && old === 0 && now > 1) this.watching.note(Saw.AT_ONCE, now)
    const slot = Math.floor((address - rowOf(0)) / P.WORDS)
    if (slot < 0 || slot >= AT.processes || address !== rowOf(slot) + P.Fds + COPY) return
    this.watching.note(Saw.NAMES, slot, (now & KernelRows.FD_FILE) - 1)
  }
}

export const subject: Subject<FastPlan> = {
  sizes: [TABLES_BYTES],
  setUp([memory], { workers }, alone) {
    formatTables(memory!)
    const scene = sceneOf(memory!, PAGES_WORKER, alone)
    const host = scene.host()
    scene.pipe(host)
    for (let worker = 0; worker < workers; worker++) {
      sceneOf(memory!, worker, alone).begin()
      setWorkerOf(memory!, scene.fork(host), worker)
    }
  },
  act: (context) => (context.me === pageOf(context.plan) ? endThem(context) : work(context)),
  watch: (watching) => new FastWatch(watching),
  check(rules, { plan, memories: [memory], notes }) {
    const { kernel } = tablesFor(memory!, PAGE_OWNER)
    const processes = Array.from({ length: plan.workers }, (_, worker): Process => {
      const at = (field: number): number => processWord(kernel, rowOfWorker(worker), field)
      const fds = Array.from({ length: KernelRows.MAX_FDS }, (_word, fd) => fd)
      return {
        isRunning: at(P.State) === ProcState.Running,
        open: fds.filter((fd) => at(P.Fds + fd) !== 0),
      }
    })
    check(rules, notes, { plan, memory: memory!, processes, file: fileOf(kernel, PAGES_ROW, PIPE) })
  },
  nameOf: (_memory, address) => nameOf(address),
  noteOf: (kind) => N[kind] ?? Saw[kind] ?? Called[kind] ?? Seen[kind]!,
}
