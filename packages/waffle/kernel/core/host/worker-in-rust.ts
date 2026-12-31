/** Worker-side scheduling around the Rust instance. It owns the only lock and the wake cursor. */
import { CommandReader, type Runs } from "../../tables/commands.ts"
import {
  ChildNews,
  type Job,
  M,
  MEMORY_BASE,
  NONE,
  P,
  W,
  WORKER_BASE,
} from "../../tables/layout.ts"
import type { JobRequest } from "../../tables/process.ts"
import type { RustCore } from "../core.ts"
import type { HostCalls } from "../host-calls.ts"
import { JobFor } from "../shared-numbers.ts"
import { Scheduler } from "./scheduler.ts"

export class WorkerInRust extends Scheduler {
  readonly commands = new CommandReader(this.words, this.at.processes)
  /** Bound once, after the page's permission to use this number has been checked. */
  get changes(): HostCalls {
    const { core } = this
    if (!core) throw new Error("this Worker has no core yet")
    return core
  }
  attach(core: RustCore): void {
    this.core = core
    this.mutex.onDropped = () => core.lookAfter()
  }
  begin(): void {
    this.changes.beReady()
  }
  addModule(program: number, kind: Job): void {
    this.changes.addProgram(program, kind)
  }
  takeWoken(on: (slot: number) => void): void {
    this.takeFrom(this.changes, on)
  }
  dispatchJob(slot: number, job: JobRequest, queue: boolean): boolean {
    return this.changes.sendJob(slot, queue ? JobFor.ANYBODY : JobFor.IDLE, job)
  }
  giveJob(slot: number, worker: number, job: JobRequest): void {
    if (!this.changes.sendJob(slot, worker, job)) throw new Error("could not deliver a job")
  }
  replace(slot: number, job: JobRequest, runs: Runs, worker = NONE): void {
    this.changes.replace(slot, worker, job, runs)
  }
  fork(slot: number): number {
    return this.changes.fork(slot)
  }
  end(slot: number, status: number): void {
    if (this.changes.end(slot, status)) this.demandWorker()
  }
  prepareExec(slot: number): void {
    this.changes.prepareExec(slot)
  }
  closeProgram(slot: number): void {
    this.changes.closeProgram(slot)
  }
  releaseFiles(slot: number): void {
    this.changes.releaseFiles(slot)
  }
  countMemory(pages: number): number {
    return this.changes.countMemory(pages)
  }
  countMemories(count: number): number {
    return this.changes.countMemories(count)
  }
  /** Makes the program in a memory larger. `reserve` makes room for that many pages, or throws. Answers the old size, or -1. */
  growMemory(memory: number, delta: number, reserve: (pages: number) => void): number {
    const at = MEMORY_BASE + memory * M.WORDS
    for (;;) {
      const pages = this.memoryPages(memory)
      const wanted = pages + (delta >>> 0)
      if (wanted > this.words[at + M.Maximum]!) return -1
      try {
        reserve(wanted)
      } catch {
        return -1
      }
      if (this.changes.growMemory(memory, pages, wanted)) return pages
    }
  }
  /** This Worker says that there should be one with nothing to do, for whatever starts next. */
  get needsSpare(): boolean {
    return this.words[WORKER_BASE + this.worker * W.WORDS + W.Spare] === 1
  }
  set needsSpare(needs: boolean) {
    this.changes.setSpare(needs)
  }
  starve(exhausted: boolean): void {
    this.noteStarvation(exhausted, this.changes.starve(exhausted))
  }
  ran(slot: number, units: number, moreMs = 0, pages = NONE): void {
    this.changes.ran(slot, this.elapsed(moreMs), units, pages)
  }
  stoodStill(slot: number): void {
    const home = this.homeOf(slot)
    if (this.proc(home, P.News) === ChildNews.STOPPING || this.mustHold(home))
      this.changes.stoodStill(slot)
  }
  critical(slot: number, change: 1 | -1): boolean {
    return this.changes.critical(slot, change > 0)
  }
  endDispatch(slot: number): void {
    if (this.proc(slot, P.Critical) > 0) this.changes.critical(slot, false)
  }
  claimSignal(slot: number): number {
    return this.changes.claimSignal(slot)?.signal ?? 0
  }
  wakeProcess(slot: number): void {
    this.changes.wakeProcess(slot)
  }
}
