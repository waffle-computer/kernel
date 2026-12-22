import { accepted } from "./site-disk.ts"

const MAX_READERS = 2
/** Some programs wait between two reads, for this many turns of the microtask queue at most. */
const REST_TURNS = 20

export type Read = () => Promise<void>

/** Programs that read while something else changes the volume, each read at a random moment. */
export class LiveReads {
  /** How many reads there were. */
  count = 0

  constructor(private readonly random: (below: number) => number) {}

  private async readUntil(over: () => boolean, reads: readonly Read[]): Promise<void> {
    const rest = 1 + this.random(2) * REST_TURNS
    while (reads.length > 0) {
      for (let turn = this.random(rest); turn > 0; turn--) await undefined
      if (over()) return
      await reads[this.random(reads.length)]!()
      this.count++
    }
  }

  /** Whether `change` was accepted. Up to two programs make any of `reads` until it is over. */
  async beside(change: () => Promise<unknown>, reads: readonly Read[]): Promise<boolean> {
    let over = false
    const changed = accepted(change()).finally(() => {
      over = true
    })
    const readers = Array.from({ length: this.random(MAX_READERS + 1) }, () =>
      this.readUntil(() => over, reads),
    )
    const [done] = await Promise.all([changed, ...readers])
    return done
  }
}
