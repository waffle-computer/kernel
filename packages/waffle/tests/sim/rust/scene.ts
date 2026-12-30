/** How a run on the kernel's core in Rust begins. The module here has no planted fault that counts, and its accesses are no steps. */
import { FdFlag } from "../../../kernel/abi/wire.ts"
import type { Around, RustCore } from "../../../kernel/core/core.ts"
import { answerOf, valueOf } from "../../../kernel/core/reply.ts"
import { Answer } from "../../../kernel/core/shared-numbers.ts"
import { Disposition, MaskChange } from "../../../kernel/tables/process.ts"
import { Job, NONE, P } from "../../../kernel/tables/layout.ts"
import { AT } from "../lock/tables.ts"
import type { Scene } from "../parts/scene.ts"
import { rowOf } from "../parts/tables.ts"
import type { WasmAlone } from "../threads.ts"
import { coreAlone } from "./core.ts"
import type { ProgramExports } from "./program.ts"

/** Without a program that comes from a file. */
const NO_VERSION = 0n

/** What only programs call. The part beside them passes these numbers on as they are. */
interface SceneExports extends ProgramExports {
  dispose(caller: number, signal: number, how: Disposition): number
  /** `kind` says what is made. Answers a descriptor. */
  make(caller: number, kind: number, about: number, flags: number): number
  set_flags(caller: number, fd: number, flags: number): number
  /** With no flags its ends stay open when another program begins. */
  pipe(caller: number, flags: number): number
  /** The path is on the stage. */
  open_staged(caller: number, flags: number, how: number, mode: number, bytes: number): number
  setsid(caller: number): number
  setpgid(caller: number, pid: number, group: number): number
  /** What the program tells is on the stage. */
  set_terminal(caller: number, fd: number, asked: number, argument: number, how: number): bigint
}
const nobodyElse = (worker: number): Around => ({
  at: AT,
  worker,
  // Nobody else has the lock, so it never waits. If it had to, `awaitLock` says so.
  mutex: { mayPark: true },
  parkedAt: 0,
  awaitLock() {
    throw new Error("a scene is made while somebody has the lock")
  },
})
export class SceneInRust implements Scene {
  protected readonly core: RustCore
  private readonly words: Int32Array
  constructor(worker: number, alone: WasmAlone) {
    this.words = new Int32Array(alone.memory.buffer)
    this.core = coreAlone(nobodyElse(worker), alone)
  }
  protected get calls(): SceneExports {
    return this.core.kernel as unknown as SceneExports
  }
  protected works(answer: number | undefined): number {
    if (answer === undefined || answer < 0) throw new Error(`a scene can't be made: ${answer}`)
    return answer
  }
  /** The same for an answer of two numbers. The second one is what the program gets. */
  protected done(reply: bigint): number {
    const answer = answerOf(reply)
    if (answer !== Answer.DONE) throw new Error(`a scene can't be made: ${answer}`)
    return valueOf(reply)
  }
  host(): number {
    return this.works(this.core.createHost())
  }
  fork(parent: number): number {
    return this.works(this.core.fork(parent))
  }
  pidOf(slot: number): number {
    return this.words[rowOf(slot) + P.Pid]!
  }
  begin(): void {
    this.core.beReady()
  }
  beginThread(slot: number, program: number): number {
    const { core } = this
    core.addProgram(program, Job.Exec)
    this.works(core.spawnThread(slot, program, 0, NO_VERSION))
    // A Worker gives no thread to itself, so this one waits in the queue.
    const thread = core.nextJob(true)
    if (thread === NONE) throw new Error("nobody begins the second thread")
    core.finishJob(thread)
    return thread
  }
  pipe(slot: number): void {
    this.works(this.calls.pipe(this.core.caller(slot), 0))
  }
  neverWaits(slot: number, fd: number): void {
    this.works(this.calls.set_flags(this.core.caller(slot), fd, FdFlag.NONBLOCK))
  }
  copy(slot: number, fd: number): void {
    this.works(this.core.dup(slot, fd, 0, false, false))
  }
  close(slot: number, fd: number): void {
    this.works(this.core.close(slot, fd))
  }
  end(slot: number): void {
    this.core.end(slot, 0)
  }
  reserve(slot: number, bytes: number): void {
    this.works(this.core.reserve(slot, bytes))
  }
  handles(slot: number, signal: number): void {
    this.works(this.calls.dispose(this.core.caller(slot), signal, Disposition.Handle))
  }
  ignores(slot: number, signal: number): void {
    this.works(this.calls.dispose(this.core.caller(slot), signal, Disposition.Ignore))
  }
  holdsBack(slot: number, signals: number): void {
    this.core.changeMask(slot, MaskChange.Set, signals)
  }
}
