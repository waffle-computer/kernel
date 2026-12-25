/**
 * Several Workers copy and close a descriptor with the calls that take the lock by themselves, and the page tells one of them to
 * stop. That one may win the lock once more after it was marked. Then whoever waits can take the lock over at any time, and the
 * one that stops has to leave it alone.
 */
import { Undertaker } from "../../../../kernel/page/burial.ts"
import { Condemned, Head, KernelRows, P, PAGE_OWNER, ProcState } from "../../../kernel/core.ts"
import type { Context, Subject } from "../../threads.ts"
import { Seen } from "../../lock/watch.ts"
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
  tablesForPage,
} from "../tables.ts"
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

function work({ me, plan, memories: [memory], note, atRisk }: Context<FastPlan>): void {
  const tables = tablesFor(memory!, me)
  const { kernel, files } = tables
  kernel.mutex.chaos = files.lock.chaos = atRisk
  const { dup, close } = fastCallsOf(tables)
  const slot = rowOfWorker(me)
  try {
    for (let time = 0; time < plan.times; time++) {
      note(N.COPIED, dup(slot, PIPE, COPY, 0))
      note(N.CLOSED, close(slot, COPY))
    }
  } catch (error) {
    if (!(error instanceof Condemned)) throw error
    note(N.STOPPED)
  }
}
async function endFirst(context: Context<FastPlan>): Promise<void> {
  const { plan, memories, note, terminate, gone, beMainThread, pause, atRisk } = context
  beMainThread()
  const { kernel, files } = tablesForPage(memories[0]!)
  kernel.mutex.chaos = atRisk
  for (let step = 0; step < plan.after; step++) pause()
  const worker = { terminate: () => terminate(VICTIM) } as unknown as Worker
  const target = { worker, number: VICTIM, gone: gone(VICTIM) }
  const { undone } = await new Undertaker(kernel, files).condemn(target)
  note(N.BURIED, undone)
}

const NOTED = AT.base + Head.UNDO
class FastWatch extends CallWatch {
  stored(address: number, old: number, now: number): void {
    if (address === NOTED && old === 0 && now > 1) this.watching.note(Saw.AT_ONCE, now)
    const slot = Math.floor((address - rowOf(0)) / P.WORDS)
    if (slot < 0 || slot >= AT.processes || address !== rowOf(slot) + P.Fds + COPY) return
    this.watching.note(Saw.NAMES, slot, (now & KernelRows.FD_FILE) - 1)
  }
}

export const subject: Subject<FastPlan> = {
  sizes: [TABLES_BYTES],
  setUp([memory], { workers }) {
    formatTables(memory!)
    const { kernel } = tablesFor(memory!, PAGE_OWNER)
    const host = kernel.createHost(PAGES_WORKER)
    kernel.pipe(host, false)
    for (let worker = 0; worker < workers; worker++) {
      tablesFor(memory!, worker).kernel.begin()
      kernel.setProc(kernel.fork(host), P.Worker, worker)
    }
  },
  act: (context) => (context.me === pageOf(context.plan) ? endFirst(context) : work(context)),
  watch: (watching) => new FastWatch(watching),
  check(rules, { plan, memories: [memory], notes }) {
    const { kernel } = tablesFor(memory!, PAGE_OWNER)
    const processes = Array.from({ length: plan.workers }, (_, worker): Process => {
      const at = (field: number): number => kernel.proc(rowOfWorker(worker), field)
      const fds = Array.from({ length: KernelRows.MAX_FDS }, (_word, fd) => fd)
      return {
        isRunning: at(P.State) === ProcState.Running,
        open: fds.filter((fd) => at(P.Fds + fd) !== 0),
      }
    })
    check(rules, notes, { plan, memory: memory!, processes, file: kernel.file(PAGES_ROW, PIPE) })
  },
  nameOf: (_memory, address) => nameOf(address),
  noteOf: (kind) => N[kind] ?? Saw[kind] ?? Called[kind] ?? Seen[kind]!,
}
