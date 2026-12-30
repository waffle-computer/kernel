/** How a run begins: with what a program or the page can do, made by the core that the run is about, while nobody else has a turn. */
import { FdFlag } from "../../../kernel/abi/wire.ts"
import { Disposition, MaskChange } from "../../../kernel/tables/process.ts"
import { F, Job, NONE, P } from "../../../kernel/tables/layout.ts"
import { Kernel, KernelRows } from "../../kernel/core.ts"
import { AT } from "../lock/tables.ts"
import { SceneInRust } from "../rust/scene.ts"
import type { WasmAlone } from "../threads.ts"
import { rowOf } from "./tables.ts"

/** What processes of one Worker do. A process is named by its row. Whatever doesn't work ends the run. */
export interface Scene {
  /** Another process of the page. */
  host(): number
  fork(parent: number): number
  /** The number by which programs know it. */
  pidOf(slot: number): number
  /** This Worker is ready for programs. */
  begin(): void
  /** The second thread of a process begins in this Worker, which is ready and has the program with this number. Answers its row. */
  beginThread(slot: number, program: number): number
  /** Its ends have the two lowest descriptors that are free. */
  pipe(slot: number): void
  /** Nobody who has the open file behind this descriptor waits at it, as `fcntl` says it. */
  neverWaits(slot: number, fd: number): void
  /** The copy has the lowest descriptor that is free. */
  copy(slot: number, fd: number): void
  close(slot: number, fd: number): void
  /** It ends by itself. */
  end(slot: number): void
  /** Takes memory of the system for so many bytes. */
  reserve(slot: number, bytes: number): void
  /** It has a handler for this signal. */
  handles(slot: number, signal: number): void
  ignores(slot: number, signal: number): void
  /** It holds back these signals and no others. */
  holdsBack(slot: number, signals: number): void
}
export class SceneInTypeScript implements Scene {
  protected readonly kernel: Kernel
  constructor(
    protected readonly memory: SharedArrayBuffer,
    protected readonly worker: number,
  ) {
    this.kernel = new Kernel(memory, AT, worker)
  }
  protected works(answer: number): number {
    if (answer < 0) throw new Error(`a scene can't be made: ${answer}`)
    return answer
  }
  host(): number {
    return this.works(this.kernel.createHost(this.worker))
  }
  fork(parent: number): number {
    return this.works(this.kernel.fork(parent))
  }
  pidOf(slot: number): number {
    return this.kernel.proc(slot, P.Pid)
  }
  begin(): void {
    this.kernel.begin()
  }
  beginThread(slot: number, program: number): number {
    const { kernel } = this
    kernel.addModule(program, Job.Exec)
    this.works(kernel.spawnThread(slot, program, 0))
    const thread = kernel.nextJob()
    if (thread === NONE) throw new Error("nobody begins the second thread")
    kernel.finishJob(thread)
    return thread
  }
  pipe(slot: number): void {
    const made = this.kernel.pipe(slot, false)
    if (typeof made === "number") this.works(made)
  }
  neverWaits(slot: number, fd: number): void {
    const { kernel } = this
    const word = KernelRows.FILE_BASE + kernel.file(slot, fd) * F.WORDS + F.Flags
    kernel.update(() => kernel.set(word, kernel.words[word]! | FdFlag.NONBLOCK))
  }
  copy(slot: number, fd: number): void {
    this.works(this.kernel.dup(slot, fd, 0, false, false))
  }
  close(slot: number, fd: number): void {
    this.works(this.kernel.close(slot, fd))
  }
  end(slot: number): void {
    this.kernel.end(slot, 0)
  }
  reserve(slot: number, bytes: number): void {
    this.works(this.kernel.reserve(slot, bytes))
  }
  handles(slot: number, signal: number): void {
    this.works(this.kernel.dispose(slot, signal, Disposition.Handle, false))
  }
  ignores(slot: number, signal: number): void {
    this.works(this.kernel.dispose(slot, signal, Disposition.Ignore, false))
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
export function setWorkerOf(memory: SharedArrayBuffer, slot: number, worker: number): void {
  new Int32Array(memory)[rowOf(slot) + P.Worker] = worker
}
/** A process runs a program of its own, and is no longer in the memory of its parent. */
export function beginsProgram(memory: SharedArrayBuffer, slot: number): void {
  new Int32Array(memory)[rowOf(slot) + P.Executed] = 1
}
