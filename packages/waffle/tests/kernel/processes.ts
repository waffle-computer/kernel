/** Process setup on the same tables and with the same host as the program under test. */
import { makeTask, type Task } from "../../kernel/worker/task/task.ts"
import { type Kernel, startLocked } from "../../kernel/core.ts"
import { P, PROC_BASE, ROOT_UID } from "../../kernel/tables/layout.ts"
import { StartingInRust } from "../../kernel/core/starting-in-rust.ts"
import { startFirst } from "../../kernel/page/own/first.ts"

/** A small kernel starts synchronously. A real page keeps the request until the lock is free. */
export function startFor(kernel: Kernel, slot: number, request: Uint8Array, first = false): number {
  const { core } = kernel
  if (!core) {
    const start = first ? startFirst : startLocked
    return kernel.update(() => start(kernel, slot, request))
  }
  const starting = new StartingInRust({ kernel, forNotes: core }, slot, request, first)
  const pid = starting.begin()
  if (starting.isHalfDone) starting.giveUp()
  return pid
}

/** The module already knows its Worker. The comparison host takes the number separately. */
export function tryCreateHost(
  kernel: Kernel,
  worker = kernel.worker,
  uid = ROOT_UID,
  gid = ROOT_UID,
): number {
  const { core } = kernel
  if (core) return core.createHost(uid, gid)
  return kernel.createHost(worker, uid, gid)
}

/** A fixture must have a real slot before it reads a row or constructs a task. */
export function createHost(...given: Parameters<typeof tryCreateHost>): number {
  const slot = tryCreateHost(...given)
  if (slot < 0) throw new Error(`no process: ${slot}`)
  return slot
}

/** Only for staging a row while its process is idle. A live change must go through the core. */
export function setProcessWord(
  kernel: Pick<Kernel, "words" | "at">,
  slot: number,
  field: P,
  value: number,
): void {
  if (slot < 0 || slot >= kernel.at.processes) throw new RangeError(`no process ${slot}`)
  Atomics.store(kernel.words, PROC_BASE + slot * P.WORDS + field, value)
}

/** A root process with a program's limits. The caller gives it its working directory. */
export function programTask(kernel: Kernel, worker = kernel.worker): Task {
  const slot = createHost(kernel, worker)
  setProcessWord(kernel, slot, P.IsPage, 0)
  return makeTask(slot, kernel.proc(slot, P.Pid))
}

/** Keep an errno for cases that fill the tables. Rust must answer the whole call itself. */
export function forkProcess(kernel: Kernel, parent: number): number {
  const { core } = kernel
  if (!core) return kernel.fork(parent)
  const slot = core.fork(parent)
  if (slot === undefined) throw new Error("the core left a fork unfinished")
  return slot
}

export function endProcess(kernel: Kernel, slot: number, status: number): void {
  if (slot < 0) throw new RangeError(`no process ${slot}`)
  const { core } = kernel
  if (!core) return kernel.end(slot, status)
  const unplaced = core.end(slot, status)
  if (unplaced === undefined) throw new Error("the core left an exit unfinished")
  if (unplaced) core.demandWorker()
}
