/** A process with a pipe, for the tests of what the links of its descriptors in `/proc` lead to. */
import { setProcessWord } from "../processes.ts"
import { Hand } from "../../../../../lab/combined/core/cases.ts"
import { P } from "../../../kernel/tables/layout.ts"
import type { Findings } from "./findings.ts"
import { OUT } from "./program.ts"
import { WatchProgram } from "./watching-program.ts"

export const [USER, GROUP, OTHERS] = [1000, 100, 1001]
/** The link of a descriptor. */
export const nameOf = (fd: number, pid: number | string = "self"): string => `/proc/${pid}/fd/${fd}`

export class Piped {
  readonly h = new Hand(false)
  readonly program: WatchProgram
  /** The ends of the pipe. They are the first descriptors. */
  readonly reads: number
  readonly writes: number
  constructor(readonly f: Findings) {
    this.h.addProc()
    this.program = new WatchProgram(this.h)
    this.h.world.programs.beFirst(0)
    this.become(USER, GROUP)
    f.equal("pipe", this.program.pipe(), 0)
    this.reads = this.program.view.getInt32(OUT, true)
    this.writes = this.program.view.getInt32(OUT + Int32Array.BYTES_PER_ELEMENT, true)
  }
  become(uid: number, gid: number): void {
    const { kernel } = this.h.world
    setProcessWord(kernel, this.h.task.slot, P.Uid, uid)
    setProcessWord(kernel, this.h.task.slot, P.Gid, gid)
  }
}
