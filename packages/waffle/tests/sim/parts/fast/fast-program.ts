/**
 * Several Workers copy and close a descriptor with the calls that take the lock by themselves, and the page tells one of them to
 * stop. That one may win the lock once more after it was marked. Then whoever waits can take the lock over at any time, and the
 * one that stops has to leave it alone.
 */
import { Undertaker } from "../../../../kernel/page/burial.ts"
import { Condemned, KernelRows, P, PAGE_OWNER, ProcState } from "../../../kernel/core.ts"
import type { Context, Subject } from "../../threads.ts"
import { Seen } from "../../lock/watch.ts"
import { Called, CallWatch } from "../calls.ts"
import { nameOf } from "../names.ts"
import {
  fastCallsOf,
  formatTables,
  PAGES_WORKER,
  TABLES_BYTES,
  tablesFor,
  tablesForPage,
} from "../tables.ts"
import { COPY, type FastPlan, N, pageOf, PIPE, VICTIM } from "./plan.ts"
import { check, type Process } from "./rules.ts"

/** The first row belongs to the page's own process, the next ones to the Workers' in turn. */
const FIRST = 1

function work({ me, plan, memories: [memory], note, atRisk }: Context<FastPlan>): void {
  const tables = tablesFor(memory!, me)
  const { kernel, files } = tables
  kernel.mutex.chaos = files.lock.chaos = atRisk
  const { dup, close } = fastCallsOf(tables)
  try {
    for (let time = 0; time < plan.times; time++) {
      note(N.COPIED, dup(FIRST + me, PIPE, COPY, 0))
      note(N.CLOSED, close(FIRST + me, COPY))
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
  watch: (watching) => new CallWatch(watching),
  check(rules, { plan, memories: [memory], notes }) {
    const { kernel } = tablesFor(memory!, PAGE_OWNER)
    const processes = Array.from({ length: plan.workers }, (_, worker): Process => {
      const at = (field: number): number => kernel.proc(FIRST + worker, field)
      const fds = Array.from({ length: KernelRows.MAX_FDS }, (_word, fd) => fd)
      return {
        isRunning: at(P.State) === ProcState.Running,
        open: fds.filter((fd) => at(P.Fds + fd) !== 0),
      }
    })
    check(rules, notes, { plan, memory: memory!, processes })
  },
  nameOf: (_memory, address) => nameOf(address),
  noteOf: (kind) => N[kind] ?? Called[kind] ?? Seen[kind]!,
}
