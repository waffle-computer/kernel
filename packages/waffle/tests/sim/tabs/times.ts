/** How long everything takes that the browser, the device and a runtime decide, in ms. A run draws one of these each time. */
import type { Decisions } from "../engine.ts"

export const TIMES_MS = {
  /** Until a message or an answer arrives. */
  delay: [0, 0.1, 2, 15],
  /** An IndexedDB open in Firefox can outlast the first look for a site's sign. */
  sign: [0, 0, 0, 600],
  /** One piece of the disk Worker's work. */
  work: [1, 5, 120, 400, 400],
  /** A runtime gets its first programs. */
  install: [0, 30, 700],
  /** Until the browser stops a page that nobody looks at. */
  suspend: [100, 500, 3000],
  /** The browser ends a Worker, and then frees its files. */
  stop: [0, 5, 300, 2000],
  unlock: [0, 5, 90],
  /** The files are gone so long after the sign of a clear. */
  clear: [0, 5, 300, 300],
} as const
export type TimeOf = keyof typeof TIMES_MS
/** Which of several events comes next. The first is the oldest. */
const NEXT = "schedule"
const isTime = (stream: string): stream is TimeOf => stream in TIMES_MS

/** What takes another time than the shortest one. */
export type Times = { readonly [Name in TimeOf]?: (typeof TIMES_MS)[Name][number] }
/** What is different once in a run: one message takes so long, or the newest of several events goes first. */
export type Odd = { readonly late: (typeof TIMES_MS)["delay"][number] } | { readonly newest: true }
/**
 * Each of these takes the same time whenever it is asked. When several events could come next, the oldest one goes first. `at` says
 * which message or which of those turns is the odd one, counted from 0.
 */
export class WrittenTimes implements Decisions {
  /** So many messages or turns there were that could be the odd one. */
  chances = 0
  constructor(
    private readonly times: Times,
    private readonly odd?: Odd,
    private readonly at = 0,
  ) {}
  pick(stream: string, options: number): number {
    const { odd } = this
    if (stream === NEXT && odd && "newest" in odd) return this.isOdd() ? options - 1 : 0
    if (!isTime(stream)) return 0
    const values: readonly number[] = TIMES_MS[stream]
    const isLate = stream === "delay" && odd && "late" in odd && this.isOdd()
    return values.indexOf((isLate ? odd.late : this.times[stream]) ?? values[0]!)
  }
  private isOdd(): boolean {
    return this.chances++ === this.at
  }
}
