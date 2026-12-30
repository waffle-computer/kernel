/** Other processes and threads for the cases. A Worker of a page needs these too, so nothing here asks for Bun or Node. */
import { addProgram, beginWorker, finishJob, nextJob, setIdle } from "../worker-jobs.ts"
import { makeTask, type Task } from "../../../kernel/worker/task/task.ts"
import { setProcessWord } from "../processes.ts"
import type { Hand } from "../../../../../lab/combined/core/cases.ts"
import { Job, P } from "../../../kernel/tables/layout.ts"

/** For `kernel.replace`: the program that a thread starts, and what `/proc` says of it. */
export const START = { kind: Job.Exec, module: 0, block: 0, value: 0, bytes: 0, arena: 0, from: 0 }
export const NEXT = { path: "/bin/next", args: new Uint8Array(4), name: "next" }

export const childOf = (h: Hand, task: Task, worker?: number): Task => {
  const { kernel } = h.world
  const slot = kernel.fork(task.slot)
  if (slot < 0) throw new Error(`fork: ${slot}`)
  if (worker !== undefined) setProcessWord(kernel, slot, P.Worker, worker)
  return makeTask(slot, kernel.proc(slot, P.Pid))
}
/** Another thread of a process, which has begun when it `runs`. Answers its row. */
export function thread(h: Hand, task: Task, runs: boolean): number {
  const { kernel } = h.world
  addProgram(kernel, 0, Job.Thread)
  beginWorker(kernel)
  setIdle(kernel, false)
  if (kernel.spawnThread(task.slot, 0, 0) < 0) throw new Error("no thread")
  if (runs) finishJob(kernel, nextJob(kernel))
  return (kernel as unknown as { nextThread(slot: number): number }).nextThread(task.slot)
}
/** Another thread of a process, of the one that calls or of `first`, as somebody who can make calls too. From now on both keep the files that they use. */
export function secondThread(h: Hand, first = h.task): Task {
  const slot = thread(h, first, true)
  const second = makeTask(slot, first.pid, first.slot, h.world.kernel.proc(slot, P.Thread))
  first.threaded = second.threaded = true
  return second
}
