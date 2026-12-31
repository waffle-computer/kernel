/** The processes whose programs have a port to the page. The page holds on to the process itself and not to its number, as a pidfd does on Linux. */
import { NONE, P, ProcState, Signal } from "../tables/layout.ts"
import { LockTaken } from "../tables/lock.ts"
import type { TableOwner } from "../core/host/table-owner.ts"
import { unlessTold } from "../core.ts"

/** One process, whatever it goes on as with `exec`. A later one with the same number is another one. */
export interface Process {
  readonly pid: number
  readonly slot: number
  /** What the page compares. */
  readonly name: symbol
  /** Settled when nothing of the program before runs any more. */
  ending: Promise<void> | undefined
  isKilled: boolean
  /** From then on its number and its row can be those of another one. */
  isOver: boolean
}

export class Processes {
  private readonly known = new Map<number, Process>()
  constructor(
    private readonly kernel: TableOwner,
    /** The whole system has ended. */
    private readonly ended: AbortSignal,
  ) {}

  /** The one that has this number now. */
  of(pid: number): Process {
    const known = this.known.get(pid)
    if (known && this.isAlive(known)) return known
    const name = Symbol(`process ${pid}`)
    const slot = this.kernel.find(pid)
    const process = { pid, slot, name, ending: undefined, isKilled: false, isOver: false }
    this.known.set(pid, process)
    return process
  }
  private isAlive(process: Process): boolean {
    process.isOver ||= !this.isThere(process)
    return !process.isOver
  }
  private isThere({ slot, pid }: Process): boolean {
    const { kernel } = this
    if (slot === NONE || kernel.proc(slot, P.Pid) !== pid) return false
    return kernel.proc(slot, P.State) !== (ProcState.Free as number)
  }
  /** Finds out which ones are over, and forgets them. A number comes again only after four million others, so a look every second is in time. */
  look(): void {
    for (const [pid, process] of Array.from(this.known))
      if (!this.isAlive(process)) this.known.delete(pid)
  }
  /** Whatever it runs by now. */
  kill(process: Process): void {
    if (process.isKilled) return
    process.isKilled = true
    const { ended } = this
    const isPointless = (): boolean => ended.aborted || !this.isAlive(process)
    const { kernel } = this
    const stop = (): void => {
      if (isPointless()) return
      const { core } = kernel
      // The page hides its instance until the current change has finished.
      if (!core && kernel.mutex.held()) throw new LockTaken("a page update is in progress")
      if (!core) throw new Error("no instance to end a lane process")
      // The page stands outside of the system, so this ends its first process too, as Linux ends a container.
      core.signalProcess(process.pid, Signal.KILL, process.slot, true)
    }
    kernel.whenFree(stop, undefined, isPointless).catch(unlessTold)
  }
}
