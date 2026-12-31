/** Work for the Worker itself has one disk row. Calls of threads use their own rows. */
import { DiskQueue } from "../../worker/task/patient.ts"
import type { Unfinished } from "../../worker/task/unfinished.ts"
import type { RustCore } from "../core.ts"
import { PageFileRows } from "../page-file-rows.ts"
import type { WorkerInRust } from "./worker-in-rust.ts"

export class WorkerFiles {
  private readonly queue = new DiskQueue()
  readonly memory
  readonly at
  readonly w
  readonly questions
  readonly lock
  private readonly rows
  constructor(
    private readonly kernel: WorkerInRust,
    private readonly core: RustCore,
  ) {
    this.memory = kernel.memory
    this.at = kernel.at
    this.w = kernel.words.subarray(this.at.base)
    this.lock = kernel.mutex
    this.questions = core.pending
    this.rows = new PageFileRows(kernel)
  }

  identityOf(row: number): number {
    return this.rows.identityOf(row)
  }

  greet(slot: number): void {
    this.core.fileOver(slot)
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
