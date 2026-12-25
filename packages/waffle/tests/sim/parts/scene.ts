/** How a run begins: with what a program or the page can do, made by the core that the run is about, while nobody else has a turn. */
import { Disposition, Job, Kernel, MaskChange, NONE, P } from "../../kernel/core.ts"
import { AT } from "../lock/tables.ts"
import { SceneInRust } from "../rust/scene.ts"
import type { WasmAlone } from "../threads.ts"
import { rowOf } from "./tables.ts"

/** What processes of one Worker do. A process is named by its row. Whatever doesn't work ends the run. */
export interface Scene {
  /** Another process of the page. */
  host(): number
  fork(parent: number): number
  /** This Worker is ready for programs. */
  begin(): void
  /** The second thread of a process begins in this Worker, which is ready and has the program with this number. */
  beginThread(slot: number, program: number): void
  /** Its ends have the two lowest descriptors that are free. */
  pipe(slot: number): void
  close(slot: number, fd: number): void
  /** Takes memory of the system for so many bytes. */
  reserve(slot: number, bytes: number): void
  /** It has a handler for this signal. */
  handles(slot: number, signal: number): void
  /** It holds back these signals and no others. */
  holdsBack(slot: number, signals: number): void
}
class SceneInTypeScript implements Scene {
  private readonly kernel: Kernel
  constructor(
    memory: SharedArrayBuffer,
    private readonly worker: number,
  ) {
    this.kernel = new Kernel(memory, AT, worker)
  }
  private works(answer: number): number {
    if (answer < 0) throw new Error(`a scene can't be made: ${answer}`)
    return answer
  }
  host(): number {
    return this.works(this.kernel.createHost(this.worker))
  }
  fork(parent: number): number {
    return this.works(this.kernel.fork(parent))
  }
  begin(): void {
    this.kernel.begin()
  }
  beginThread(slot: number, program: number): void {
    const { kernel } = this
    kernel.addModule(program, Job.Exec)
    this.works(kernel.spawnThread(slot, program, 0))
    const thread = kernel.nextJob()
    if (thread === NONE) throw new Error("nobody begins the second thread")
    kernel.finishJob(thread)
  }
  pipe(slot: number): void {
    const made = this.kernel.pipe(slot, false)
    if (typeof made === "number") this.works(made)
  }
  close(slot: number, fd: number): void {
    this.works(this.kernel.close(slot, fd))
  }
  reserve(slot: number, bytes: number): void {
    this.works(this.kernel.reserve(slot, bytes))
  }
  handles(slot: number, signal: number): void {
    this.works(this.kernel.dispose(slot, signal, Disposition.Handle, false))
  }
  holdsBack(slot: number, signals: number): void {
    this.kernel.changeMask(slot, MaskChange.Set, signals)
  }
}
/** `alone` is there when the run is about the core in Rust. */
export const sceneOf = (
  memory: SharedArrayBuffer,
  worker: number,
  alone: WasmAlone | undefined,
): Scene => (alone ? new SceneInRust(worker, alone) : new SceneInTypeScript(memory, worker))

/** In which Worker a process runs. That is up to the page and the host, so no call says it. */
export function runsIn(memory: SharedArrayBuffer, slot: number, worker: number): void {
  new Int32Array(memory)[rowOf(slot) + P.Worker] = worker
}
