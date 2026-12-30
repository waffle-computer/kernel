/** Program and thread setup through the host attached to this Worker. */
import type { Runs } from "../../kernel/tables/commands.ts"
import { G, NONE, P } from "../../kernel/tables/layout.ts"
import type { JobRequest } from "../../kernel/tables/process.ts"
import { completed } from "./host-reply.ts"
import type { Scheduler } from "../../kernel/core/host/scheduler.ts"
import { comparisonKernel } from "./processes.ts"

export class ProgramStarts {
  constructor(private readonly kernel: Scheduler) {}

  tryBeFirst(slot: number): number {
    const { kernel } = this
    const answer = (kernel.core ?? comparisonKernel(kernel)).beFirst(slot)
    if (!Number.isInteger(answer) || answer > 0)
      throw new Error(`invalid first process reply: ${answer}`)
    if (answer === 0 && kernel.words[G.First] !== slot + 1)
      throw new Error(`slot ${slot} did not become the first process`)
    return answer
  }

  beFirst(slot: number): number {
    const answer = this.tryBeFirst(slot)
    if (answer !== 0) throw new Error(`cannot become the first process: ${answer}`)
    return answer
  }

  prepareExec(slot: number): void {
    const { kernel } = this
    const { core } = kernel
    if (!core) return comparisonKernel(kernel).prepareExec(slot)
    const before = kernel.proc(slot, P.Executed)
    if (core.prepareExec(slot) !== true) throw new Error("the host left exec unfinished")
    if (kernel.proc(slot, P.Executed) !== before + 1) throw new Error("exec did not advance")
  }

  closeProgram(slot: number): void {
    const { kernel } = this
    const { core } = kernel
    if (!core) return comparisonKernel(kernel).closeProgram(slot)
    completed(core.closeProgram(slot), "close the program")
    if (kernel.proc(slot, P.Program) !== 0) throw new Error("the program is still open")
  }

  runs(slot: number, command: Runs): void {
    const { kernel } = this
    const { core } = kernel
    if (!core) return comparisonKernel(kernel).runs(slot, command)
    completed(core.runs(slot, command), "record the command")
  }

  /** A job may need the Worker that already has the program. Otherwise any Worker can take it. */
  replace(slot: number, job: JobRequest, command: Runs, worker = NONE): void {
    const { kernel } = this
    const { core } = kernel
    if (!core) return comparisonKernel(kernel).replace(slot, job, command, worker)
    completed(core.replace(slot, worker, job, command), "replace the program")
  }

  setRunning(slot: number, running: boolean): void {
    const { kernel } = this
    const { core } = kernel
    if (!core) return comparisonKernel(kernel).setRunning(slot, running)
    completed(core.setRunning(slot, running), "set the running state")
    if (kernel.proc(slot, P.Active) !== Number(running))
      throw new Error(`wrong running state for slot ${slot}`)
  }

  spawnThread(slot: number, module: number, argument: number, version = 0n): number {
    const { kernel } = this
    const home = kernel.proc(slot, P.Home)
    const before = kernel.proc(home, P.Threads)
    const id = (kernel.core ?? comparisonKernel(kernel)).spawnThread(
      slot,
      module,
      argument,
      version,
    )
    if (Number.isInteger(id) && id < 0) return id
    if (!Number.isInteger(id) || id === 0 || kernel.proc(home, P.Threads) !== before + 1)
      throw new Error(`thread ${id} was not created for process ${home}`)
    if (kernel.threadOf(home, id) === NONE) throw new Error(`no slot for thread ${id}`)
    return id
  }

  releaseFiles(slot: number): void {
    const { kernel } = this
    const { core } = kernel
    if (!core) return comparisonKernel(kernel).releaseFiles(slot)
    completed(core.releaseFiles(slot), "release the files")
  }
}
