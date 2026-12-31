/** The files of the two programs, and what they do with them. */
import type { HostCalls } from "../../../../kernel/core/host-calls.ts"
import type { WorkerInRust } from "../../../../kernel/core/host/worker-in-rust.ts"
import { offeredBy } from "../../rust/core.ts"
import { ProgramInRust, stagePath } from "../../rust/program.ts"
import { type Removes, removesOf } from "../../rust/removes.ts"
import { needed, type WasmAlone } from "../../threads.ts"
import { FileSceneInRust } from "../file-scene.ts"
import { PAGES_WORKER } from "../tables.ts"
import { Act } from "./plan.ts"

/** Both programs have it open, and it has a name until somebody takes that away. */
const NAMED = "/named"
/** In the order in which each program has opened them. */
const [NAMED_FD, NAMELESS_FD] = [0, 1] as const
const MODES = [0o600, 0o640] as const

function removerOf(core: HostCalls, slot: number, memory: WebAssembly.Memory) {
  const removes: Removes = removesOf(offeredBy(core), memory)
  return (path: string) => removes(core.caller(slot), stagePath(core, path), core.stage.byteOffset)
}

class RestScene extends FileSceneInRust {
  constructor(private readonly alone: WasmAlone) {
    super(PAGES_WORKER, alone)
  }
  /** The files of the program in this row. */
  openAll(slot: number): void {
    const own = `/of-${slot}`
    this.open(slot, NAMED)
    this.open(slot, own)
    this.works(removerOf(this.core, slot, this.alone.memory)(own))
  }
}
export const restSceneOf = (alone: WasmAlone | undefined): RestScene => new RestScene(needed(alone))

interface ModeCalls {
  /** `fchmod` */
  chmod_open(caller: number, fd: number, mode: number): number
}
export class Changes extends ProgramInRust {
  private readonly remove: (path: string) => number
  private count = 0
  constructor(kernel: WorkerInRust, slot: number, memory: WebAssembly.Memory) {
    super(kernel, slot)
    this.remove = removerOf(this.core, slot, memory)
  }
  /** The answer, or an errno below 0. */
  make(act: Act): number {
    if (act === Act.WRITE) return this.append(NAMED_FD)
    if (act === Act.WRITE_NAMELESS) return this.append(NAMELESS_FD)
    if (act === Act.REMOVE) return this.onceFree(() => this.remove(NAMED))
    const mode = MODES[this.count++ % MODES.length]!
    const calls = this.core.kernel as unknown as ModeCalls
    return this.onceFree(() => calls.chmod_open(this.caller, NAMED_FD, mode))
  }
  private append(fd: number): number {
    const count = this.write(fd, Uint8Array.of(1), 0)
    this.endWrite()
    return count
  }
}
