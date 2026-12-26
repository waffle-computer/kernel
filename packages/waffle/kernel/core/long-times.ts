/**
 * How long programs have run, in units of 0.01 ms. A word of 32 bits begins again at 0 after 12 hours. So a byte beside it says how
 * long it is at least, in steps of 6 hours, and both together hold up to 63 days.
 *
 * Neither the thread that counts nor who reads takes a lock, so a word and its byte may come from different moments. The byte
 * changes only when the time is 3 hours past what it says then. So both still tell the time of the word when there are up to 3
 * hours between them. That is so for a thread that runs. An ended thread or child can leave days at once.
 */
export const LONG_TIME = { STEP: 2 ** 31, MARGIN: 2 ** 30, MOST_STEPS: 0xff } as const
/** So many of them are a millisecond. */
export const TIME_UNITS = 100
const { STEP, MARGIN, MOST_STEPS } = LONG_TIME
/** Which byte of `P.LongTimes` belongs to which time. */
export enum LongTime {
  Cpu,
  Past,
  Children,
  Exec,
}
export function longTime(word: number, steps: number): number {
  const least = steps * STEP
  return least + ((word - least) >>> 0)
}
/** What the byte says of a time, when it said `before` until now. */
export function stepsOf(units: number, before: number): number {
  const past = units - before * STEP
  if (past >= 0 && past < STEP + MARGIN) return before
  return Math.min(Math.max(Math.floor((units - MARGIN) / STEP), 0), MOST_STEPS)
}
