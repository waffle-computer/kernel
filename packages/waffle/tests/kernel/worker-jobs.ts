/** Workers that a test plays on the program's own tables. */
import { JobFor } from "../../kernel/core/shared-numbers.ts"
import {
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
import type { Kernel } from "./core.ts"

function completed(reply: boolean | void, what: string): void {
  if (reply !== true) throw new Error(`the host did not ${what}`)
}

function workerWord(kernel: Kernel, word: W, worker = kernel.worker): number {
  return Atomics.load(kernel.words, WORKER_BASE + worker * W.WORDS + word)
}

/** The same host as the Worker under test. An incomplete Rust answer is never a second call. */
export class WorkerJobs {
  constructor(private readonly kernel: Kernel) {}

  begin(): void {
    const { kernel } = this
    const { core } = kernel
    if (!core) return kernel.begin()
    completed(core.beReady(), "start the Worker")
    if (workerWord(kernel, W.State) === WorkerState.Off) throw new Error("the Worker is still off")
  }
  addModule(module: number, kind: Job): void {
    const { kernel } = this
    const { core } = kernel
    if (!core) return kernel.addModule(module, kind)
    completed(core.addProgram(module, kind), "register the program")
  }
  setIdle(idle: boolean): void {
    const { kernel } = this
    const { core } = kernel
    if (!core) return kernel.setIdle(idle)
    completed(core.setIdle(idle), "set the idle state")
  }

  setLoad(count: number): void {
    const { kernel } = this
    const { core } = kernel
    if (!core) return kernel.setLoad(count)
    completed(core.setLoad(count), "set the Worker load")
    if (workerWord(kernel, W.Load) !== count) throw new Error("wrong Worker load")
  }

  setActive(count: number): void {
    const { kernel } = this
    const { core } = kernel
    if (!core) return kernel.setActive(count)
    completed(core.setActive(count), "set the active count")
    if (workerWord(kernel, W.Active) !== count) throw new Error("wrong active count")
  }

  allow(worker: number, birth: number): void {
    const { kernel } = this
    const { core } = kernel
    if (!core) return kernel.allow(worker, birth)
    completed(core.allow(worker, birth), "allow the Worker")
    if (workerWord(kernel, W.Birth, worker) !== birth) throw new Error("wrong Worker generation")
  }

  /** A Worker can look for work without finding any. A fixture that finishes a job must have one. */
  nextJob(mayQueue = true): number {
    const { kernel } = this
    const slot = (kernel.core ?? kernel).nextJob(mayQueue)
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
    else kernel.finishJob(slot)
    if (kernel.proc(slot, P.Job) !== Job.None) throw new Error(`job still in slot ${slot}`)
  }

  setSpare(needed: boolean): void {
    const { kernel } = this
    const { core } = kernel
    if (core) completed(core.setSpare(needed), "request a spare Worker")
    else kernel.needsSpare = needed
    if (workerWord(kernel, W.Spare) !== Number(needed)) throw new Error("wrong spare request")
  }

  demandWorker(): void {
    const { kernel } = this
    const { core, words } = kernel
    if (!core) return kernel.demandWorker()
    const before = Atomics.load(words, G.Demand)
    completed(core.demandWorker(), "request a Worker")
    if (Atomics.load(words, G.Demand) === before) throw new Error("no new Worker request")
  }
  setRoom(room: number): void {
    const { kernel } = this
    const { core } = kernel
    if (core) completed(core.setRoom(room), "set the room for Workers")
    else kernel.room = room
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
    else kernel.giveJob(slot, worker, job)
    if (kernel.proc(slot, P.Worker) !== worker || kernel.proc(slot, P.Job) !== job.kind)
      throw new Error(`no job for Worker ${worker}`)
  }

  dispatchJob(slot: number, job: JobRequest, queue: boolean): boolean {
    const { kernel } = this
    const { core } = kernel
    if (!core) return kernel.dispatchJob(slot, job, queue)
    const sent = core.sendJob(slot, queue ? JobFor.ANYBODY : JobFor.IDLE, job)
    if (typeof sent !== "boolean") throw new Error("the host did not answer the job request")
    if (sent && kernel.proc(slot, P.Job) !== job.kind)
      throw new Error(`job missing in slot ${slot}`)
    return sent
  }
}
