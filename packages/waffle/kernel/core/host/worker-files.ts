/** Work for the Worker itself has one disk row. Calls of threads use their own rows. */
import { FIRST_PROCESS_LOAD } from "../../tables/memory.ts"
import { Head, LoadField, LoadState } from "../../tables/store.ts"
import { DiskQueue } from "../../worker/task/patient.ts"
import type { Unfinished } from "../../worker/task/unfinished.ts"
import type { RustCore } from "../core.ts"
import { PageFileRows } from "../page-file-rows.ts"
import type { WorkerInRust } from "./worker-in-rust.ts"

export class WorkerFiles {
  private readonly queue = new DiskQueue()
  readonly questions
  readonly lock
  private readonly rows
  constructor(
    private readonly kernel: WorkerInRust,
    core: RustCore,
  ) {
    this.lock = kernel.mutex
    this.questions = core.pending
    this.rows = new PageFileRows(kernel)
  }

  identityOf(row: number): number {
    return this.rows.identityOf(row)
  }

  greet(slot: number): void {
    const { words, at } = this.kernel
    const row = at.base + Head.LOADS + (FIRST_PROCESS_LOAD + slot) * LoadField.WORDS
    Atomics.compareExchange(words, row + LoadField.STATE, LoadState.DONE, LoadState.NONE)
    this.questions.forget(slot)
  }

  callOver(slot: number): void {
    this.questions.withdraw(slot)
  }

  patient(work: () => number, by?: Unfinished): Promise<number> {
    const once = (): number => {
      this.kernel.heed()
      return work()
    }
    return this.queue.patient(
      () => this.kernel.whenFree(once),
      () => by?.asked ?? 0,
    )
  }
}
