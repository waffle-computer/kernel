/** What one turn of something costs, from rounds of many turns. */

/** Long enough for the clock of every engine. */
const ROUND_MS = 10
/** A little more than is needed, because the next try may be quicker. */
const MARGIN = 1.2
const MOST_FASTER = 10
/** Below this a clock says nothing. */
const LEAST_MS = 0.1
/** So many turns take longer than a round when each makes a call: a loop around nothing takes more than a nanosecond. */
const MOST_TURNS = ROUND_MS * 1e6
/** Makes so many turns. It answers 0, or the first mistake. */
export type Run = (turns: number) => number | Promise<number>

export class Rounds {
  private turns = 1
  /** Milliseconds for one turn in the fastest round, because other work of the machine only adds. */
  fastest = Infinity
  constructor(
    private readonly name: string,
    private readonly run: Run,
    private readonly now: () => number = () => performance.now(),
  ) {}
  /** Goes on until a round was long enough. A pause can make one of few turns look so. Then the next is too short, and only says how many turns it takes. */
  async next(): Promise<void> {
    for (;;) {
      const ms = await this.took()
      if (ms >= ROUND_MS) {
        this.fastest = Math.min(this.fastest, ms / this.turns)
        return
      }
      const faster = Math.min(MOST_FASTER, (MARGIN * ROUND_MS) / Math.max(ms, LEAST_MS))
      this.turns = Math.ceil(this.turns * faster)
      if (this.turns > MOST_TURNS) throw new Error(`${this.name}: it takes no time`)
    }
  }
  private async took(): Promise<number> {
    const start = this.now()
    const answer = await this.run(this.turns)
    if (answer !== 0) throw new Error(`${this.name}: ${answer}`)
    return this.now() - start
  }
}
