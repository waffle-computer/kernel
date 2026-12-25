/** One change of the terminal's row, from the moment in which all of it counts. */
import { Saw } from "./plan.ts"

export type Move = readonly [from: number, to: number]
const NONE: Move = [0, 0]

export class Changed {
  constructor(
    readonly actor: number,
    readonly step: number,
    private readonly words: ReadonlyMap<Saw, Move>,
  ) {}
  /** By how much a position has moved. */
  by(what: Saw): number {
    const [from, to] = this.words.get(what) ?? NONE
    return to - from
  }
  /** Where a position was before. */
  from(what: Saw): number {
    return (this.words.get(what) ?? NONE)[0]
  }
  /** What the word is now, if it is another one. */
  now(what: Saw): number | undefined {
    const [from, to] = this.words.get(what) ?? NONE
    return from === to ? undefined : to
  }
  /** Somebody else has put everything back. */
  get isUndone(): boolean {
    return Array.from(this.words.values()).every(([from, to]) => from === to)
  }
  get where(): string {
    const moves = Array.from(this.words, ([what, [from, to]]) => `${Saw[what]} ${from} to ${to}`)
    return `actor ${this.actor} at step ${this.step}: ${moves.join(", ")}`
  }
}
