/**
 * How far this realm's clock is from a reference clock another realm answers with. Each round is
 * this realm's reading, the reference's answer, then this realm's reading again. The answer was
 * read in between, so every round bounds the offset, and all rounds bound it together.
 */

/** One `performance.now()` reading's coarsening in a cross-origin isolated realm: at most 20 us. */
const COARSENING_NS = 20_000n
/**
 * Clocks that can agree, bounded this closely, are left alone: normally after one round. With the
 * coarsening of both readings this keeps a Worker within 100 us of the kernel, so two within 200 us.
 */
const CLOSE_NS = 60_000n
/** A clock that can agree but only got slow rounds, on a loaded machine, stops here. */
const MAX_ROUNDS = 16
/**
 * A clock that is off may take this many: half of what is left of its bound can be its error. On two
 * cores shared with two busy threads, up to 28 were needed.
 */
const MAX_CORRECTING_ROUNDS = 128

export class ClockOffset {
  /** The offset is at least this, once a round has been taken. */
  #low = 0n
  /** The offset is at most this, once a round has been taken. */
  #high = 0n
  #rounds = 0

  /** True while another round is worth taking. */
  get open(): boolean {
    if (this.#rounds === 0) return true
    if (this.#high - this.#low <= CLOSE_NS) return false
    return this.#rounds < (this.correction === 0n ? MAX_ROUNDS : MAX_CORRECTING_ROUNDS)
  }

  add(before: bigint, reference: bigint, after: bigint): void {
    const low = reference - after
    const high = reference - before
    if (this.#rounds === 0 || low > this.#low) this.#low = low
    if (this.#rounds === 0 || high < this.#high) this.#high = high
    this.#rounds++
  }

  /**
   * What to add to this realm's clock: nothing while the rounds allow the clocks to agree, else the
   * middle of the bounds. Both ends of a round are coarsened, so each bound is that much uncertain.
   */
  get correction(): bigint {
    const slack = 2n * COARSENING_NS
    if (this.#low <= slack && this.#high >= -slack) return 0n
    return (this.#low + this.#high) / 2n
  }
}
