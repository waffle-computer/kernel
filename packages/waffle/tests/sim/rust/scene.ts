/** How a run on the kernel's core in Rust begins. The module here has no planted fault that counts, and its accesses are no steps. */
import type { Around, RustCore } from "../../../kernel/core/core.ts"
import { Disposition, Job, MaskChange } from "../../kernel/core.ts"
import { AT } from "../lock/tables.ts"
import type { Scene } from "../parts/scene.ts"
import type { WasmAlone } from "../threads.ts"
import { coreAlone } from "./core.ts"
import type { ProgramExports } from "./program.ts"

/** Without a program that comes from a file. */
const NO_VERSION = 0n
const NONE = -1

/** What only programs call, and their numbers are the ones that the module takes. */
interface SceneExports extends ProgramExports {
  /** What the program does with the signal, see `Disposition`. */
  dispose(caller: number, signal: number, how: Disposition): number
}
const nobodyElse = (worker: number): Around => ({
  at: AT,
  worker,
  mutex: {},
  parkedAt: 0,
  awaitLock() {
    throw new Error("a scene is made while somebody has the lock")
  },
})
export class SceneInRust implements Scene {
  private readonly core: RustCore
  constructor(worker: number, alone: WasmAlone) {
    this.core = coreAlone(nobodyElse(worker), alone)
  }
  private get calls(): SceneExports {
    return this.core.kernel as unknown as SceneExports
  }
  private works(answer: number | undefined): number {
    if (answer === undefined || answer < 0) throw new Error(`a scene can't be made: ${answer}`)
    return answer
  }
  host(): number {
    return this.works(this.core.createHost())
  }
  fork(parent: number): number {
    return this.works(this.core.fork(parent))
  }
  begin(): void {
    this.core.beReady()
  }
  beginThread(slot: number, program: number): void {
    const { core } = this
    core.addProgram(program, Job.Exec)
    this.works(core.spawnThread(slot, program, 0, NO_VERSION))
    const thread = core.nextJob(false)
    if (thread === NONE) throw new Error("nobody begins the second thread")
    core.finishJob(thread)
  }
  pipe(slot: number): void {
    const made = this.core.pipes(slot, 1)
    if (typeof made === "number") this.works(made)
  }
  close(slot: number, fd: number): void {
    this.works(this.core.close(slot, fd))
  }
  reserve(slot: number, bytes: number): void {
    this.works(this.core.reserve(slot, bytes))
  }
  handles(slot: number, signal: number): void {
    this.works(this.calls.dispose(this.core.caller(slot), signal, Disposition.Handle))
  }
  holdsBack(slot: number, signals: number): void {
    this.core.changeMask(slot, MaskChange.Set, signals)
  }
}
