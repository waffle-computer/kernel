/** The calls of a program at its files. */
import type { WorkerInRust } from "../../../../kernel/core/host/worker-in-rust.ts"
import { Open } from "../../../../kernel/abi/wire.ts"
import { OpenHas, OpenHow, Step as CallStep } from "../../../../kernel/core/shared-numbers.ts"
import { Access, Errno } from "../../../../kernel/tables/layout.ts"
import { PAGE } from "../../../../kernel/tables/store.ts"
import { offeredBy, onceFree } from "../../rust/core.ts"
import { AT_POSITION, ProgramInRust } from "../../rust/program.ts"
import { removesOf, type Removes, type Renames, renamesOf } from "../../rust/removes.ts"
import { Does, type Step } from "./plan.ts"

const MODE = 0o644
const HOW = Access.Read | Access.Write | OpenHow.FOLLOW
/** The core takes the first 64 bytes of a path in registers. */
const PATH_ROOM = 64
const LONG = 2 * PAGE + 1
const SHORT = 100
const FREE = -1
/** They need an open file. */
const OF_THE_FILE: ReadonlySet<Does> = new Set([Does.WRITE, Does.CUT, Does.EMPTY, Does.CLOSE])

interface Opens {
  open_staged(caller: number, flags: number, how: number, mode: number, bytes: number): number
}
/** Somebody else has taken the name away. Then this program goes on without that file. */
const isGone = (answer: number): boolean => answer === -Errno.NOENT
function worked(answer: number): number {
  if (answer < 0 || answer >= OpenHas.HALF) throw new Error(`a call at a file answers ${answer}`)
  return answer
}

export class FileCalls extends ProgramInRust {
  private readonly removes: Removes
  private readonly renames: Renames
  private fd = FREE

  constructor(
    private readonly owner: WorkerInRust,
    private readonly row: number,
    memory: WebAssembly.Memory,
  ) {
    super(owner, row)
    const offered = offeredBy(this.core)
    this.removes = removesOf(offered, memory)
    this.renames = renamesOf(offered, memory)
  }

  make({ does, path = "", to = "" }: Step): void {
    if (this.fd === FREE && OF_THE_FILE.has(does)) return
    switch (does) {
      case Does.REAP:
        return this.reap()
      case Does.OPEN:
        this.fd = worked(this.open(path))
        return
      case Does.WRITE:
        return this.grow()
      case Does.CUT:
        return this.cut(BigInt(SHORT))
      case Does.EMPTY:
        worked(this.empty(this.fd))
        return
      case Does.CLOSE:
        worked(this.core.close(this.row, this.fd))
        this.fd = FREE
        return
      case Does.UNLINK:
        return this.freeing(() => this.removes(this.caller, this.put(path, 0), this.at(0)))
      case Does.RENAME:
        return this.freeing(() =>
          this.renames(this.caller, this.put(path, 0), this.at(0), this.put(to, 1), this.at(1)),
        )
    }
  }
  /** The first or the second path of a call. */
  private at(which: number): number {
    return this.core.stage.byteOffset + which * PATH_ROOM
  }
  private put(path: string, which: number): number {
    const { stage } = this.core
    const from = which * PATH_ROOM
    stage.fill(0, from, from + PATH_ROOM)
    for (let i = 0; i < path.length; i++) stage[from + i] = path.charCodeAt(i)
    return path.length
  }
  private open(path: string): number {
    const calls = this.core.kernel as unknown as Opens
    const make = () => calls.open_staged(this.caller, Open.CREAT, HOW, MODE, this.put(path, 0))
    return onceFree(this.owner, make)
  }
  /** In several calls, because each takes no more than the stage holds. */
  private grow(): void {
    const { core, calls, caller, fd } = this
    const { stage } = core
    for (let left = LONG; left > 0;) {
      const bytes = Math.min(left, stage.length)
      const put = (how: number): bigint => {
        stage.fill(1, 0, bytes)
        return calls.write(caller, fd, AT_POSITION, bytes, how)
      }
      left -= this.over(worked(this.step(CallStep.WHOLE, put)))
    }
  }
  private cut(size: bigint): void {
    const { calls, caller, fd } = this
    this.over(worked(this.step(CallStep.WHOLE, (how) => calls.truncate(caller, fd, size, how))))
  }
  private freeing(change: () => number): void {
    const answer = onceFree(this.owner, change)
    if (!isGone(answer)) worked(answer)
    this.reap()
  }
  private reap(): void {
    while (this.core.reapStep()) {}
  }
}
