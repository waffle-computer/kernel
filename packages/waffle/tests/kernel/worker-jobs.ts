/** Workers that a test plays on the program's own tables. */
import { JobFor } from "../../kernel/core/shared-numbers.ts"
import {
  BLOCK_BASE,
  BLOCK_BYTES,
  G,
  Job,
  NONE,
  P,
  ProcState,
  W,
  WORKER_BASE,
  WorkerState,
} from "../../kernel/tables/layout.ts"
import type { JobRequest } from "../../kernel/tables/process.ts"
import type { Scheduler } from "../../kernel/core/host/scheduler.ts"
import { comparisonKernel } from "./processes.ts"
import { completed } from "./host-reply.ts"

function workerWord(kernel: Scheduler, word: W, worker = kernel.worker): number {
  return Atomics.load(kernel.words, WORKER_BASE + worker * W.WORDS + word)
}

/** The same host as the Worker under test. An incomplete Rust answer is never a second call. */
export class WorkerJobs {
  constructor(private readonly kernel: Scheduler) {}

  /** A full table is an answer. A returned range must already belong to this thread. */
  tryReserve(slot: number, bytes: number): number {
    const { kernel } = this
    const first = (kernel.core ?? comparisonKernel(kernel)).reserve(slot, bytes)
    if (first === NONE) return first
    const end = first + Math.ceil(bytes / BLOCK_BYTES)
    if (!Number.isInteger(first) || first < 0 || end > kernel.at.blocks)
      throw new Error(`invalid first block: ${first}`)
    for (let i = first; i < end; i++) {
      if (kernel.words[BLOCK_BASE + i] !== slot + 1)
        throw new Error(`block ${i} was not reserved for thread ${slot}`)
    }
    return first
  }

  reserve(slot: number, bytes: number): number {
    const first = this.tryReserve(slot, bytes)
    if (first === NONE) throw new Error("no blocks for the job")
    return first
  }

  releaseBlocks(first: number, bytes: number): void {
    const { kernel } = this
    if (!kernel.core) return comparisonKernel(kernel).releaseBlocks(first, bytes)
    completed(kernel.core.releaseBlocks(first, bytes), "release the job blocks")
    const end = first + Math.ceil(bytes / BLOCK_BYTES)
    for (let i = first; i < end; i++) {
      if (kernel.words[BLOCK_BASE + i] !== 0) throw new Error(`block ${i} was not released`)
    }
  }

  retire(worker: number, stamp: number): boolean {
    const { kernel } = this
    if (!kernel.core) return comparisonKernel(kernel).retire(worker, stamp)
    const retired = kernel.core.endResting(worker, stamp)
    if (typeof retired !== "boolean") throw new Error("missing retirement reply")
    if (retired && workerWord(kernel, W.State, worker) !== WorkerState.Dead)
      throw new Error(`Worker ${worker} is still available`)
    return retired
  }

  dismissAll(): void {
    const { kernel } = this
    if (!kernel.core) return comparisonKernel(kernel).dismissAll()
    completed(kernel.core.dismissAll(), "dismiss the Workers")
  }

  begin(): void {
    const { kernel } = this
    const { core } = kernel
    if (!core) return comparisonKernel(kernel).begin()
    completed(core.beReady(), "start the Worker")
    if (workerWord(kernel, W.State) === WorkerState.Off) throw new Error("the Worker is still off")
  }
  addModule(module: number, kind: Job): void {
    const { kernel } = this
    const { core } = kernel
    if (!core) return comparisonKernel(kernel).addModule(module, kind)
    completed(core.addProgram(module, kind), "register the program")
  }
  setIdle(idle: boolean): void {
    const { kernel } = this
    const { core } = kernel
    if (!core) return comparisonKernel(kernel).setIdle(idle)
    completed(core.setIdle(idle), "set the idle state")
  }

  setLoad(count: number): void {
    const { kernel } = this
    const { core } = kernel
    if (!core) return comparisonKernel(kernel).setLoad(count)
    completed(core.setLoad(count), "set the Worker load")
    if (workerWord(kernel, W.Load) !== count) throw new Error("wrong Worker load")
  }

  setActive(count: number): void {
    const { kernel } = this
    const { core } = kernel
    if (!core) return comparisonKernel(kernel).setActive(count)
    completed(core.setActive(count), "set the active count")
    if (workerWord(kernel, W.Active) !== count) throw new Error("wrong active count")
  }

  allow(worker: number, birth: number): void {
    const { kernel } = this
    const { core } = kernel
    if (!core) return comparisonKernel(kernel).allow(worker, birth)
    completed(core.allow(worker, birth), "allow the Worker")
    if (workerWord(kernel, W.Birth, worker) !== birth) throw new Error("wrong Worker generation")
  }

  /** A Worker can look for work without finding any. A fixture that finishes a job must have one. */
  nextJob(mayQueue = true): number {
    const { kernel } = this
    const slot = (kernel.core ?? comparisonKernel(kernel)).nextJob(mayQueue)
    if (!Number.isInteger(slot) || slot < NONE || slot >= kernel.at.processes)
      throw new Error(`invalid job slot: ${slot}`)
    if (slot === NONE) return slot
    if (
      kernel.proc(slot, P.State) !== ProcState.Running ||
      kernel.proc(slot, P.Worker) !== kernel.worker ||
      kernel.proc(slot, P.Job) === Job.None
    )
      throw new Error(`no job in slot ${slot} for Worker ${kernel.worker}`)
    return slot
  }

  finishJob(slot: number): void {
    const { kernel } = this
    if (slot === NONE) throw new Error("no job for this Worker")
    if (
      !Number.isInteger(slot) ||
      slot < 0 ||
      slot >= kernel.at.processes ||
      kernel.proc(slot, P.Job) === Job.None
    )
      throw new Error(`no job in slot ${slot}`)
    const { core } = kernel
    if (core) completed(core.finishJob(slot), "finish the job")
    else comparisonKernel(kernel).finishJob(slot)
    if (kernel.proc(slot, P.Job) !== Job.None) throw new Error(`job still in slot ${slot}`)
  }

  setSpare(needed: boolean): void {
    const { kernel } = this
    const { core } = kernel
    if (core) completed(core.setSpare(needed), "request a spare Worker")
    else comparisonKernel(kernel).needsSpare = needed
    if (workerWord(kernel, W.Spare) !== Number(needed)) throw new Error("wrong spare request")
  }

  demandWorker(): void {
    const { kernel } = this
    const { core, words } = kernel
    if (!core) return comparisonKernel(kernel).demandWorker()
    const before = Atomics.load(words, G.Demand)
    completed(core.demandWorker(), "request a Worker")
    if (Atomics.load(words, G.Demand) === before) throw new Error("no new Worker request")
  }
  setRoom(room: number): void {
    const { kernel } = this
    const { core } = kernel
    if (core) completed(core.setRoom(room), "set the room for Workers")
    else comparisonKernel(kernel).room = room
    if (this.room !== room) throw new Error("wrong room for Workers")
  }
  get room(): number {
    return Atomics.load(this.kernel.words, G.Room)
  }
  get queued(): number {
    return Atomics.load(this.kernel.words, G.Queued)
  }

  /** A job for this Worker in particular cannot wait in the general queue. */
  giveJob(slot: number, worker: number, job: JobRequest): void {
    const { kernel } = this
    const { core } = kernel
    if (core) completed(core.sendJob(slot, worker, job), "send the job")
    else comparisonKernel(kernel).giveJob(slot, worker, job)
    if (kernel.proc(slot, P.Worker) !== worker || kernel.proc(slot, P.Job) !== job.kind)
      throw new Error(`no job for Worker ${worker}`)
  }

  dispatchJob(slot: number, job: JobRequest, queue: boolean): boolean {
    const { kernel } = this
    const { core } = kernel
    if (!core) return comparisonKernel(kernel).dispatchJob(slot, job, queue)
    const sent = core.sendJob(slot, queue ? JobFor.ANYBODY : JobFor.IDLE, job)
    if (typeof sent !== "boolean") throw new Error("the host did not answer the job request")
    if (sent && kernel.proc(slot, P.Job) !== job.kind)
      throw new Error(`job missing in slot ${slot}`)
    return sent
  }
}
