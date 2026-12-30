/** Who goes on before whom in the line for a turn, counted in slices. How fast the computer is makes no difference to that. */
import { host as outside } from "../../../kernel/worker/task/host-calls.ts"
import type { SuspendHost } from "../../../kernel/worker/suspend-host.ts"
import type { Task } from "../../../kernel/worker/task/task.ts"
import { type Result, sh } from "./driver.ts"

export interface PassedOver {
  /** How often a program stood in line that had waited for something, or had just begun. */
  readonly stood: number
  /**
   * So many slices of the programs that only compute began before such a program went on, at most. The kernel takes several of a
   * line in one turn, so those that the ones ahead of it had to let go first are not counted again, see `perTurn`.
   */
  readonly most: number
  /** All slices of those that only compute. */
  readonly slices: number
}
interface Place {
  readonly hadSlice: boolean
  /** How many slices had begun when it came. */
  readonly since: number
  /** How many stood there then that do not only compute. */
  readonly ahead: number
}
class Watch {
  /** Whose slice it is. */
  private running: Task | undefined
  private readonly inLine = new Map<Task, Place>()
  /**
   * Those that have used up a slice and have not waited since. The kernel also takes out whoever forks or becomes another program,
   * which nobody hears of here. So one of these that comes again may stand in either line.
   */
  private readonly computing = new Set<Task>()
  /** Those of them that do nothing else, so there is no doubt about their line. */
  private onlyCompute: ReadonlySet<Task> = new Set()
  private readonly passed: number[] = []
  private slices = 0

  constructor(
    host: SuspendHost,
    private readonly perTurn: number,
  ) {
    const tick = host.tick.bind(host)
    const wait = host.wait.bind(host)
    host.tick = (p) => {
      const answer = tick(p)
      if (answer === 0 && !outside.calling) this.running = p
      return answer
    }
    // Not every program asks for its turn again when it goes on. It may wait, fork or end first.
    host.wait = (p) => {
      const place = p.yielding ? this.comes(p) : this.waits(p)
      this.running = undefined
      const goesOn = wait(p)
      if (place) void goesOn.then(() => this.goesOn(p, place))
      return goesOn
    }
  }
  private waits(p: Task): undefined {
    this.computing.delete(p)
  }
  private comes(p: Task): Place {
    if (this.running === p) this.computing.add(p)
    const ahead = Array.from(this.inLine.keys()).filter(
      (other) => !this.onlyCompute.has(other),
    ).length
    const place = { hadSlice: this.computing.has(p), since: this.slices, ahead }
    this.inLine.set(p, place)
    return place
  }
  private goesOn(p: Task, { hadSlice, since, ahead }: Place): void {
    // It came before the count began.
    if (!this.inLine.delete(p)) return
    if (this.onlyCompute.has(p) && this.computing.has(p)) this.slices++
    if (hadSlice) return
    const turnsBefore = Math.floor(ahead / this.perTurn)
    this.passed.push(this.slices - since - turnsBefore * this.perTurn)
  }
  /** Forgets what was counted, and who stands in line now. Whoever computes now does nothing else, but for the one that says so. */
  begin(): void {
    this.onlyCompute = new Set(Array.from(this.computing).filter((p) => p !== this.running))
    this.inLine.clear()
    this.passed.length = 0
    this.slices = 0
  }
  end(): PassedOver {
    const { passed, slices } = this
    return { stood: passed.length, most: Math.max(0, ...passed), slices }
  }
}

/**
 * Runs `script`, and counts from the first thing that it prints to the last. By then some programs only compute. One turn takes
 * `perTurn` programs out of a line, and the next one as many out of the other line.
 */
export async function passedOver(
  host: SuspendHost,
  script: string,
  perTurn: number,
): Promise<Result & PassedOver> {
  const watch = new Watch(host, perTurn)
  let out = ""
  let counted = watch.end()
  const stdout = (bytes: Uint8Array): void => {
    if (out === "") watch.begin()
    counted = watch.end()
    out += new TextDecoder().decode(bytes)
  }
  const ended = await sh(host, script, { stdout, atOnce: true })
  return { ...ended, ...counted, out }
}
