/** What many rounds say together about one row. */

/** One round with something else on the machine must not decide, so this share of the rounds is cut off at each end. */
const CUT = 0.1
/** Fewer often look alike by accident, and then seem to be known well. */
export const FEWEST_ROUNDS = 12
/** The normal distribution is this many standard errors or more from its middle three times in a thousand. */
const RARE = 2.97

export interface Estimate {
  /** The mean of the rounds that were not cut off. */
  readonly mean: number
  readonly error: number
  /** A mean that is so far from nothing is no accident. */
  readonly sure: number
  readonly rounds: number
}
/** The trimmed mean, and its standard error after Yuen: the cut values count as the last ones that were not cut. */
export function estimate(values: readonly number[]): Estimate {
  const sorted = values.toSorted((a, b) => a - b)
  const rounds = sorted.length
  const cut = Math.floor(rounds * CUT)
  const kept = sorted.slice(cut, rounds - cut)
  const mean = meanOf(kept)
  if (rounds < FEWEST_ROUNDS) return { mean, error: Infinity, sure: Infinity, rounds }
  const [least, most] = [kept[0]!, kept.at(-1)!]
  const winsorized = sorted.map((value) => Math.min(most, Math.max(least, value)))
  const middle = meanOf(winsorized)
  const squares = winsorized.reduce((sum, value) => sum + (value - middle) ** 2, 0)
  const freedom = kept.length - 1
  const error = Math.sqrt(squares / (kept.length * freedom))
  return { mean, error, sure: error * rareFor(freedom), rounds }
}
/** The same place of Student's distribution, which is wider when few rounds tell the error. By Cornish and Fisher. */
function rareFor(freedom: number): number {
  const first = (RARE ** 3 + RARE) / 4
  const second = (5 * RARE ** 5 + 16 * RARE ** 3 + 3 * RARE) / 96
  return RARE + first / freedom + second / freedom ** 2
}
export const meanOf = (values: readonly number[]): number =>
  values.reduce((sum, value) => sum + value, 0) / values.length

export function medianOf(values: readonly number[]): number {
  const sorted = values.toSorted((a, b) => a - b)
  const middle = sorted.length >> 1
  return sorted.length % 2 === 1 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2
}
