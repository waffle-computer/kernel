/**
 * How far this realm's clock is from a reference clock another realm answers with. Each round is
 * this realm's reading, the reference's answer, then this realm's reading again. The answer was
 * read in between, so every round bounds the offset, and all rounds bound it together.
 */

/**
 * What coarsening can hide in one bound: a cross-origin isolated realm's `performance.now()` is up
 * to 20 us off, and a bound subtracts two readings.
 */
const COARSENING_NS = 40_000n
/** Close enough: two realms this near the reference are within 200 us of each other. */
const CLOSE_NS = 100_000n

export class ClockOffset {
  /** The offset read at least this, once a round has been taken. */
  #low = 0n
  /** The offset read at most this, once a round has been taken. */
  #high = 0n
  /** When the first answer arrived. */
  #began?: bigint
  #spentNs = 0n

  /**
   * `budgetNs` is how long to go on asking after the first answer, which may have waited for the
   * reference to start. The round that passes it is the last.
   */
  constructor(private readonly budgetNs: bigint) {}

  /** True while another round is worth taking. */
  get open(): boolean {
    if (this.#began === undefined) return true
    return this.error > CLOSE_NS && this.#spentNs < this.budgetNs
  }

  add(before: bigint, reference: bigint, after: bigint): void {
    const low = reference - after
    const high = reference - before
    const first = this.#began === undefined
    this.#began ??= after
    this.#spentNs = after - this.#began
    if (first || low > this.#low) this.#low = low
    if (first || high < this.#high) this.#high = high
  }

  /**
   * What to add to this realm's clock: nothing when it is close as it is, or when the bounds are
   * wide and allow the clocks to agree, as most do. Else the middle of the bounds.
   */
  get correction(): bigint {
    const middle = (this.#low + this.#high) / 2n
    const agree = this.#low <= COARSENING_NS && this.#high >= -COARSENING_NS
    if (agree && (this.#errorAt(0n) <= CLOSE_NS || this.#errorAt(middle) > CLOSE_NS)) return 0n
    return middle
  }

  /** The most this realm can be off once corrected. */
  get error(): bigint {
    return this.#errorAt(this.correction)
  }

  #errorAt(correction: bigint): bigint {
    const ahead = correction - this.#low
    const behind = this.#high - correction
    return (ahead > behind ? ahead : behind) + COARSENING_NS
  }
}
