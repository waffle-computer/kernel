/**
 * How much a Worker keeps back for programs that it has given to others. Where such a program arrives, the engine may have no memory
 * for it, and by then whoever started it has heard that it runs. So at least as many kept instances and empty memories stay here as
 * such programs are on their way. When the other Worker gets no memory, the program comes back and begins in one of them.
 *
 * Nobody says in which. If one were set apart, the next program could miss its own instance and begin in a new memory. WebKit has only
 * a few fast places for those, and a program that misses them stays slow.
 */
import type { OutsideMemory } from "../first-memory.ts"
import { NONE } from "../../tables/layout.ts"
import type { Program } from "../program.ts"
import type { Task } from "../task/task.ts"

/**
 * Whether something is kept back for `program`. An engine never gives a shared memory back, so the next program finds the one of the
 * last, and it is seldom that one has to be made. A program without a number is read from its file first wherever it starts.
 */
export const comesBack = ({ id, shared }: Program): boolean => id !== NONE && !shared

/** A process that becomes another program. */
export type Starter = Pick<Task, "home" | "pid">
interface Waiting extends Starter {
  readonly maximum: number | undefined
  /** Whether its program has not begun yet. */
  readonly isStarting: () => boolean
}

/** Programs that ask for another size of memory can't begin in these, so each size counts for itself. */
export class KeptBack {
  /** Also some that have begun by now. Nobody looks until there is too little. */
  private all: Waiting[] = []

  get isEmpty(): boolean {
    return this.all.length === 0
  }
  /** For how many programs something has to stay. */
  of({ maximum }: OutsideMemory): number {
    let count = 0
    for (const waiting of this.all) if (waiting.maximum === maximum) count++
    return count
  }
  add({ home, pid }: Starter, { maximum }: OutsideMemory, isStarting: () => boolean): void {
    this.all.push({ home, pid, maximum, isStarting })
  }
  has(p: Starter, outside: OutsideMemory): boolean {
    return this.find(p, outside) >= 0
  }
  /** The program of `p` begins here, so nothing has to stay for it. */
  end(p: Starter, outside: OutsideMemory): void {
    const at = this.find(p, outside)
    if (at >= 0) this.all.splice(at, 1)
  }
  forgetBegun(): void {
    this.all = this.all.filter(({ isStarting }) => isStarting())
  }
  private find({ home, pid }: Starter, { maximum }: OutsideMemory): number {
    const { all } = this
    for (let at = 0; at < all.length; at++) {
      const waiting = all[at]!
      if (waiting.pid === pid && waiting.home === home && waiting.maximum === maximum) return at
    }
    return -1
  }
}
