/**
 * How many slices the kernel gives to programs that have used one up, while another program waits for its turn. It counts who comes
 * into each of the two lines of a Worker and who goes on from there. How fast the computer is makes no difference to that.
 */
import { host as outside } from "../../../kernel/worker/task/host-calls.ts"
import type { SuspendHost } from "../../../kernel/worker/suspend-host.ts"
import type { Task } from "../../../kernel/worker/task/task.ts"
import { type Result, sh } from "./driver.ts"

export const Line = {
  /** `turnedAway` in the kernel: it has waited for something or has just begun, and found no time left. */
  WAITED: "waited",
  /** `nextSlice`: it has used up a slice. */
  COMPUTES: "computes",
  /**
   * It has used up a slice before, and has not waited since. If it has forked or become another program meanwhile, it is in the first
   * line, else in the second. Nothing outside of the kernel tells which.
   */
  UNSURE: "unsure",
} as const
export type Line = (typeof Line)[keyof typeof Line]
export interface Place {
  readonly line: Line
  /** How many stood before it in the line of those that have waited, at most: whoever may be in either line counts. */
  readonly ahead: number
  /** How many slices of the other line had begun when it came. */
  readonly since: number
}
export interface Passed {
  /** So many slices of the other line began before it went on. */
  readonly slices: number
  readonly ahead: number
}
export interface PassedOver {
  /** The number of the process, for each time that one went on that had surely waited. */
  readonly known: readonly number[]
  /** How often one went on that may have been in either line. */
  readonly unsure: number
  /** The one with the most slices of the other line before it. */
  readonly most: Passed
  /** All that had more before them than the rule allows. */
  readonly wrong: readonly Passed[]
  /** How many slices each process has got from the line of those that compute, by its number. */
  readonly computed: Readonly<Record<number, number>>
}
/** What this needs of a Worker. */
export interface Watched {
  tick(p: Task): number
  wait(p: Task): Promise<void>
  readonly kernel: { readonly changes: { fallsAsleep(slot: number, seen: number): unknown } }
}

/**
 * One turn takes `perTurn` out of a line. While anybody has waited, the line of those that compute has every other turn. So that many
 * go before the first ones of the other line, and as many again for each `perTurn` that stand ahead.
 */
export const mostSlices = (ahead: number, perTurn: number): number =>
  perTurn * (1 + Math.floor(ahead / perTurn))

export class Watch {
  /** Whose slice it is, as the kernel knows it. */
  private running: Task | undefined
  /** Who stands in one of the lines. The place is known a moment after it came. */
  readonly places = new Map<Task, Place | undefined>()
  private readonly lines = new Map<Task, Line>()
  /** Those that have used up a slice and have not waited since, by slot. */
  private readonly expired = new Map<number, Task>()
  private readonly passed: Passed[] = []
  private readonly known: number[] = []
  private readonly computed: Record<number, number> = {}
  private slices = 0
  private unsure = 0

  constructor(private readonly perTurn: number) {}

  /** Answers how to stop. */
  begin(host: Watched): () => void {
    const { changes } = host.kernel
    const { tick, wait } = host
    const { fallsAsleep } = changes
    host.tick = (p) => {
      const answer = tick.call(host, p)
      if (answer === 0 && !outside.calling) this.running = p
      return answer
    }
    host.wait = (p) => {
      const line = p.yielding ? this.lineOf(p) : undefined
      this.running = undefined
      const goesOn = wait.call(host, p)
      if (line) this.comes(p, line, goesOn)
      return goesOn
    }
    // Also for those that the kernel lets wait by itself.
    changes.fallsAsleep = (slot, seen) => {
      this.running = undefined
      this.expired.delete(slot)
      return fallsAsleep.call(changes, slot, seen)
    }
    return () => {
      host.tick = tick
      host.wait = wait
      changes.fallsAsleep = fallsAsleep
    }
  }
  private lineOf(p: Task): Line {
    if (this.running === p) {
      this.expired.set(p.slot, p)
      return Line.COMPUTES
    }
    return this.expired.get(p.slot) === p ? Line.UNSURE : Line.WAITED
  }
  private comes(p: Task, line: Line, goesOn: Promise<void>): void {
    this.lines.set(p, line)
    this.places.set(p, undefined)
    // Some may have been told to go on just now, and have left the line. They are heard of before this.
    queueMicrotask(() => this.places.set(p, { line, ahead: this.aheadOf(p), since: this.slices }))
    void goesOn.then(() => this.goesOn(p, line))
  }
  private aheadOf(p: Task): number {
    const all = Array.from(this.lines)
    const before = all.slice(
      0,
      all.findIndex(([other]) => other === p),
    )
    return before.filter(([, line]) => line !== Line.COMPUTES).length
  }
  private goesOn(p: Task, line: Line): void {
    const place = this.places.get(p)
    this.places.delete(p)
    this.lines.delete(p)
    if (line === Line.COMPUTES) {
      this.slices++
      this.computed[p.pid] = (this.computed[p.pid] ?? 0) + 1
      return
    }
    if (line === Line.UNSURE || !place) return void this.unsure++
    this.known.push(p.pid)
    this.passed.push({ slices: this.slices - place.since, ahead: place.ahead })
  }
  counted(): PassedOver {
    const { passed, known, unsure, computed, perTurn } = this
    const none: Passed = { slices: 0, ahead: 0 }
    return {
      known,
      unsure,
      most: passed.reduce((most, one) => (one.slices > most.slices ? one : most), none),
      wrong: passed.filter(({ slices, ahead }) => slices > mostSlices(ahead, perTurn)),
      computed,
    }
  }
}

/** Runs `script`, and counts as long as it runs. */
export async function passedOver(
  host: SuspendHost,
  script: string,
  perTurn: number,
): Promise<Result & PassedOver> {
  const watch = new Watch(perTurn)
  const stop = watch.begin(host)
  try {
    const ended = await sh(host, script)
    return { ...ended, ...watch.counted() }
  } finally {
    stop()
  }
}
