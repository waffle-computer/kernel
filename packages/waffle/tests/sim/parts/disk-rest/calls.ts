/** The files of the two programs, and what they do with them. */
import type { HostCalls } from "../../../../kernel/core/host-calls.ts"
import type { WorkerInRust } from "../../../../kernel/core/host/worker-in-rust.ts"
import { longOf } from "../../../../kernel/core/reply.ts"
import { offeredBy } from "../../rust/core.ts"
import { ProgramInRust, stagePath } from "../../rust/program.ts"
import { type Removes, removesOf } from "../../rust/removes.ts"
import { needed, type WasmAlone } from "../../threads.ts"
import { FileSceneInRust } from "../file-scene.ts"
import { PAGES_WORKER } from "../tables.ts"
import { Act } from "./plan.ts"

/** Both programs have it open, and it has a name until somebody takes that away. */
const NAMED = "/named"
/** In the order in which each program has opened them, if it has the second one. */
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
  /**
   * The files of the program in this row. It has one without a name only when it writes there. When a program with such a file is gone, the
   * page frees that file and wakes the disk Worker for it, so nobody would see that it was not woken for the change before that.
   */
  openAll(slot: number, acts: readonly Act[]): void {
    this.open(slot, NAMED)
    if (!acts.includes(Act.WRITE_NAMELESS)) return
    const own = `/of-${slot}`
    this.open(slot, own)
    this.works(removerOf(this.core, slot, this.alone.memory)(own))
  }
}
export const restSceneOf = (alone: WasmAlone | undefined): RestScene => new RestScene(needed(alone))

interface OtherCalls {
  /** `fchmod` */
  chmod_open(caller: number, fd: number, mode: number): number
  /** The first half of `sync`. The second one waits. */
  save_all(caller: number): number
}
export class Changes extends ProgramInRust {
  private readonly remove: (path: string) => number
  private count = 0
  /** It has asked for a save, and nobody can do one here. A real program doesn't come back from that call. */
  isWaiting = false
  constructor(kernel: WorkerInRust, slot: number, memory: WebAssembly.Memory) {
    super(kernel, slot)
    this.remove = removerOf(this.core, slot, memory)
  }
  /** The answer, or an errno below 0. */
  make(act: Act): number {
    if (act === Act.WRITE) return this.writeByte(NAMED_FD)
    if (act === Act.WRITE_NAMELESS) return this.writeByte(NAMELESS_FD)
    if (act === Act.REMOVE) return this.onceFree(() => this.remove(NAMED))
    if (act === Act.SYNC) return this.askForSave()
    const mode = MODES[this.count++ % MODES.length]!
    return this.onceFree(() => this.others.chmod_open(this.caller, NAMED_FD, mode))
  }
  private get others(): OtherCalls {
    return this.core.kernel as unknown as OtherCalls
  }
  private askForSave(): number {
    return this.onceFree(() => {
      const ticket = longOf(this.others.save_all(this.caller), this.core.more)
      this.isWaiting = ticket > 0n
      return this.isWaiting ? 0 : Number(ticket)
    })
  }
  /** Where this program is in the file. */
  private writeByte(fd: number): number {
    const count = this.write(fd, Uint8Array.of(1), 0)
    this.endWrite()
    return count
  }
}
