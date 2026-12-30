/** Process setup on the same tables and with the same host as the program under test. */
import type { PipePair } from "../../kernel/core/host-calls.ts"
import { type ChildStart, WaitEvent, WaitFor, WaitHow } from "../../kernel/tables/process.ts"
import type { Scheduler } from "../../kernel/core/host/scheduler.ts"
import { makeTask, type Task } from "../../kernel/worker/task/task.ts"
import { Kernel, startLocked } from "../../kernel/core.ts"
import { Over } from "../../kernel/tables/apps.ts"
import { G, NONE, P, PROC_BASE, ProcState, ROOT_UID } from "../../kernel/tables/layout.ts"
import { completed } from "./host-reply.ts"
import { WorkerJobs } from "./worker-jobs.ts"
import { required, StartingInRust } from "../../kernel/core/starting-in-rust.ts"
import { startFirst } from "../../kernel/page/own/first.ts"

/** A Rust owner without an instance cannot hand an unfinished operation to the comparison core. */
export function comparisonKernel(kernel: Scheduler): Kernel {
  if (kernel instanceof Kernel) return kernel
  throw new Error("missing test core")
}

/** A small kernel starts synchronously. A real page keeps the request until the lock is free. */
export function startFor(
  kernel: Scheduler,
  slot: number,
  request: Uint8Array,
  first = false,
): number {
  const { core } = kernel
  if (!core) {
    const start = first ? startFirst : startLocked
    const owner = comparisonKernel(kernel)
    return owner.update(() => start(owner, slot, request))
  }
  const starting = new StartingInRust({ kernel, forNotes: core }, slot, request, first)
  try {
    return starting.begin()
  } finally {
    if (starting.isHalfDone) starting.giveUp()
  }
}

/** The module already knows its Worker. The comparison host takes the number separately. */
export function tryCreateHost(
  kernel: Scheduler,
  worker = kernel.worker,
  uid = ROOT_UID,
  gid = ROOT_UID,
): number {
  const { core } = kernel
  const slot = core
    ? core.createHost(uid, gid)
    : comparisonKernel(kernel).createHost(worker, uid, gid)
  if (!Number.isInteger(slot) || slot >= kernel.at.processes)
    throw new Error(`invalid host slot: ${slot}`)
  if (slot < 0) return slot
  if (
    kernel.proc(slot, P.State) !== ProcState.Running ||
    kernel.proc(slot, P.IsPage) !== 1 ||
    kernel.proc(slot, P.Worker) !== (core ? kernel.worker : worker) ||
    kernel.proc(slot, P.Uid) !== uid ||
    kernel.proc(slot, P.Gid) !== gid
  )
    throw new Error(`no host in slot ${slot}`)
  return slot
}

/** A fixture must have a real slot before it reads a row or constructs a task. */
export function createHost(...given: Parameters<typeof tryCreateHost>): number {
  const slot = tryCreateHost(...given)
  if (slot < 0) throw new Error(`no process: ${slot}`)
  return slot
}

/** Only for staging a row while its process is idle. A live change must go through the core. */
export function setProcessWord(
  kernel: Pick<Scheduler, "words" | "at">,
  slot: number,
  field: P,
  value: number,
): void {
  if (slot < 0 || slot >= kernel.at.processes) throw new RangeError(`no process ${slot}`)
  Atomics.store(kernel.words, PROC_BASE + slot * P.WORDS + field, value)
}

/** A root process with a program's limits. The caller gives it its working directory. */
export function programTask(kernel: Scheduler, worker = kernel.worker): Task {
  const slot = createHost(kernel, worker)
  setProcessWord(kernel, slot, P.IsPage, 0)
  return makeTask(slot, kernel.proc(slot, P.Pid))
}

/** Keep an errno for cases that fill the tables. Rust must answer the whole call itself. */
export function forkProcess(kernel: Scheduler, parent: number): number {
  const slot = (kernel.core ?? comparisonKernel(kernel)).fork(parent)
  if (slot === undefined) throw new Error("the core left a fork unfinished")
  return childSlot(kernel, parent, slot)
}

/** A test that goes on to use a child needs a live row belonging to the caller. */
export function forkChild(kernel: Scheduler, caller: number): number {
  const slot = forkProcess(kernel, caller)
  if (slot < 0) throw new Error(`no child: ${slot}`)
  return slot
}

export function childSlot(kernel: Scheduler, caller: number, slot: number): number {
  if (!Number.isInteger(slot) || slot >= kernel.at.processes) throw new Error(`no child: ${slot}`)
  if (slot < 0) return slot
  const parent = kernel.proc(caller, P.Home)
  if (
    slot === parent ||
    kernel.proc(slot, P.Parent) !== parent ||
    kernel.proc(slot, P.State) !== ProcState.Running
  )
    throw new Error(`no child of ${parent} at slot ${slot}`)
  return slot
}

export function endProcess(kernel: Scheduler, slot: number, status: number): void {
  if (slot < 0) throw new RangeError(`no process ${slot}`)
  const { core } = kernel
  if (!core) return comparisonKernel(kernel).end(slot, status)
  const unplaced = core.end(slot, status)
  if (typeof unplaced !== "boolean") throw new Error("the core left an exit unfinished")
  if (unplaced) new WorkerJobs(kernel).demandWorker()
}

/** Only setup that needs a live child takes fork(). A caller testing an errno takes tryFork(). */
export class ProcessCalls {
  constructor(private readonly kernel: Scheduler) {}

  fork(parent: number): number {
    return forkChild(this.kernel, parent)
  }

  tryFork(parent: number): number {
    return forkProcess(this.kernel, parent)
  }

  trySpawn(parent: number, start: Partial<ChildStart>): number {
    const { kernel } = this
    const same = { beginsSession: false, group: undefined, mask: undefined, defaults: 0 }
    const slot = (kernel.core ?? comparisonKernel(kernel)).spawnChild(parent, { ...same, ...start })
    return childSlot(kernel, parent, slot)
  }

  /** The fixture already knows which child finished. Never park the runner for a missing reply. */
  collect(parent: number, expected: number): number {
    const { kernel } = this
    if (kernel.core) {
      const how = WaitHow.RETURNS | (WaitEvent.Ended << WaitHow.EVENTS_SHIFT)
      const waited = kernel.core.wait(parent, WaitFor.Any, 0, how)
      if (
        !waited ||
        waited.answer < 0 ||
        waited.value !== expected ||
        !Number.isInteger(waited.status)
      )
        throw new Error(`no exit status for child ${expected}`)
      return waited.status
    }
    const status = new Int32Array(2)
    const answer = comparisonKernel(kernel).wait(parent, WaitFor.Any, 0, false, status)
    if (answer !== 0 || status[0] !== expected)
      throw new Error(`no exit status for child ${expected}`)
    return status[1]!
  }

  tryClose(slot: number, fd: number): number {
    const { kernel } = this
    const result = (kernel.core ?? comparisonKernel(kernel)).close(slot, fd)
    if (result === undefined) throw new Error("missing descriptor close reply")
    if (result === 0 && kernel.file(slot, fd) >= 0)
      throw new Error(`descriptor ${fd} is still open`)
    return result
  }

  close(slot: number, fd: number): number {
    const result = this.tryClose(slot, fd)
    if (result !== 0) throw new Error(`could not close descriptor ${fd}: ${result}`)
    return result
  }

  pipes(slot: number, count: number): readonly PipePair[] | number {
    const { kernel } = this
    const pairs = (kernel.core ?? comparisonKernel(kernel)).pipes(slot, count)
    if (typeof pairs === "number" && pairs < 0) return pairs
    if (!Array.isArray(pairs) || pairs.length !== count) throw new Error("missing pipe ends")
    for (const [read, write] of pairs) {
      if (read === write || kernel.file(slot, read) < 0 || kernel.file(slot, write) < 0)
        throw new Error("invalid pipe ends")
    }
    return pairs
  }

  pipe(slot: number): PipePair {
    const made = this.pipes(slot, 1)
    if (typeof made === "number") throw new Error(`no pipe: ${made}`)
    return made[0]!
  }

  reboot(command: number): number {
    const { kernel } = this
    const answer = (kernel.core ?? comparisonKernel(kernel)).reboot(command)
    if (answer === undefined) throw new Error("missing reboot reply")
    return answer
  }

  forceStop(): void {
    stopSystem(this.kernel)
  }

  endEverybody(): void {
    const { kernel } = this
    if (!kernel.core) return comparisonKernel(kernel).endEverybody()
    const answer = kernel.core.endEverybody()
    if (answer !== 0) throw new Error(`could not end all programs: ${answer}`)
  }

  forgetChild(slot: number): void {
    const { kernel } = this
    if (!kernel.core) return comparisonKernel(kernel).forgetChild(slot)
    completed(kernel.core.forgetChild(slot), "detach the child")
    if (kernel.proc(slot, P.Parent) !== NONE) throw new Error(`child ${slot} still has a parent`)
  }

  holdThreads(slot: number): boolean {
    const { kernel } = this
    const held = (kernel.core ?? comparisonKernel(kernel)).holdThreads(slot)
    if (typeof held !== "boolean") throw new Error("missing thread hold reply")
    return held
  }

  releaseThreads(slot: number): void {
    const { kernel } = this
    if (!kernel.core) return comparisonKernel(kernel).releaseThreads(slot)
    completed(kernel.core.releaseThreads(slot), "release the other threads")
  }

  stoodStill(slot: number): void {
    const { kernel } = this
    if (!kernel.core) return comparisonKernel(kernel).stoodStill(slot)
    completed(kernel.core.stoodStill(slot), "report a stopped thread")
  }

  end(slot: number, status: number): void {
    endProcess(this.kernel, slot, status)
  }
}

/** The Rust host acquires the lock itself. The caller must be outside any change. */
export function stopSystem(kernel: Scheduler): void {
  const { core } = kernel
  if (!core) return comparisonKernel(kernel).forceStop()
  const result = required({ kernel, forNotes: core }, "stop the system", (rust) => rust.forceStop())
  if (result !== 0 || Atomics.load(kernel.words, G.Over) === Over.NO)
    throw new Error(`system did not stop: ${result}`)
}
