/** Workers that a test plays on the program's own tables. */
import { JobFor } from "../../kernel/core/shared-numbers.ts"
import { G, type Job, type JobRequest, type Kernel, NONE } from "./core.ts"

export function beginWorker(kernel: Kernel): void {
  const { core } = kernel
  if (!core) return kernel.begin()
  core.beReady()
}
export function addProgram(kernel: Kernel, module: number, kind: Job): void {
  const { core } = kernel
  if (!core) return kernel.addModule(module, kind)
  core.addProgram(module, kind)
}
export function setIdle(kernel: Kernel, idle: boolean): void {
  const host = kernel.core ?? kernel
  host.setIdle(idle)
}

/** A Worker can look for work without finding any. A fixture that finishes a job must have one. */
export function nextJob(kernel: Kernel, mayQueue = true): number {
  const slot = (kernel.core ?? kernel).nextJob(mayQueue)
  if (!Number.isInteger(slot) || slot < NONE || slot >= kernel.at.processes)
    throw new Error(`invalid job slot: ${slot}`)
  return slot
}

export function finishJob(kernel: Kernel, slot: number): void {
  if (slot === NONE) throw new Error("no job for this Worker")
  const host = kernel.core ?? kernel
  host.finishJob(slot)
}

export function setSpare(kernel: Kernel, needed: boolean): void {
  const { core } = kernel
  if (core) core.setSpare(needed)
  else kernel.needsSpare = needed
}

export function demandWorker(kernel: Kernel): void {
  const host = kernel.core ?? kernel
  host.demandWorker()
}
export function setRoom(kernel: Kernel, room: number): void {
  const { core } = kernel
  if (core) core.setRoom(room)
  else kernel.room = room
}
export const roomForWorkers = ({ words }: Kernel): number => Atomics.load(words, G.Room)
export const queuedJobs = ({ words }: Kernel): number => Atomics.load(words, G.Queued)

/** A job for this Worker in particular cannot wait in the general queue. */
export function giveJob(kernel: Kernel, slot: number, worker: number, job: JobRequest): void {
  const { core } = kernel
  if (!core) return kernel.giveJob(slot, worker, job)
  if (core.sendJob(slot, worker, job) !== true) throw new Error(`no job for Worker ${worker}`)
}

export function dispatchJob(kernel: Kernel, slot: number, job: JobRequest, queue: boolean): boolean {
  const { core } = kernel
  if (!core) return kernel.dispatchJob(slot, job, queue)
  const sent = core.sendJob(slot, queue ? JobFor.ANYBODY : JobFor.IDLE, job)
  if (typeof sent !== "boolean") throw new Error("the host did not answer the job request")
  return sent
}
