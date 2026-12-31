/** How a part of a long run has ended. */
export const Outcome = {
  /** It has gone through all, and nothing was wrong. */
  COMPLETE: "complete",
  /** Nothing was wrong until the time was over. */
  CUT_OFF: "cut off",
  FAILED: "failed",
} as const
export type Outcome = (typeof Outcome)[keyof typeof Outcome]

/** Of something without a failure. Only somebody who has set a time limit may get a part of it. */
export function outcomeOf(isWhole: boolean, seconds: number): Outcome {
  if (isWhole) return Outcome.COMPLETE
  return Number.isFinite(seconds) ? Outcome.CUT_OFF : Outcome.FAILED
}
/** Of all these together. */
export function togetherOf(outcomes: readonly Outcome[], seconds: number): Outcome {
  if (outcomes.includes(Outcome.FAILED)) return Outcome.FAILED
  return outcomeOf(!outcomes.includes(Outcome.CUT_OFF), seconds)
}

export function parseSeconds(text: string): number {
  const seconds = Number(text)
  if (seconds > 0) return seconds
  throw new Error(`Not a number of seconds: ${text}`)
}
/** A share of a list as `I/N`: every Nth, from the Ith on. With other than whole numbers nothing of the list would be in it. */
export function parseShare(text: string): readonly [part: number, parts: number] {
  const [part = 0, parts = 0] = /^\d+\/\d+$/.test(text) ? text.split("/").map(Number) : []
  if (part < parts) return [part, parts]
  throw new Error(`Not a part like 0/4: ${text}`)
}
/** In milliseconds, from any beginning. */
export type Clock = () => number
export class TimeLimit {
  private readonly begun: number
  constructor(
    readonly seconds: number,
    private readonly clock: Clock,
  ) {
    this.begun = clock()
  }
  get spent(): number {
    return (this.clock() - this.begun) / 1000
  }
  get isOver(): boolean {
    return this.spent > this.seconds
  }
}

/** What a list gets from whoever runs it. */
export interface ListRun {
  readonly args: readonly string[]
  readonly clock: Clock
  readonly say: (line: string) => void
}
export const AS_PROGRAM: ListRun = {
  args: process.argv.slice(2),
  clock: () => performance.now(),
  say: (line) => console.log(line),
}

/** The last message of a process that has a share of a list. */
export interface Said {
  readonly outcome: Outcome
}
/** The end of a program that goes through a list. `listOf` hears whether it is through, because the exit code is 0 for a part too. */
export function conclude(outcome: Outcome): void {
  if (outcome === Outcome.FAILED) process.exitCode = 1
  if (!process.send) return
  process.send({ outcome } satisfies Said)
  process.disconnect!()
}
