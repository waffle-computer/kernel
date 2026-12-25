import { RandomStream, type Seed } from "../random.ts"

/** Numbers for the choices that make a case. */
export class Dice {
  private readonly numbers: RandomStream
  constructor(seed: Seed) {
    this.numbers = new RandomStream(seed, "case")
  }
  below(bound: number): number {
    return this.numbers.below(bound)
  }
  between(least: number, most: number): number {
    return least + this.below(most - least + 1)
  }
  chance(odds: number): boolean {
    return this.numbers.fraction() < odds
  }
  pick<T>(from: readonly T[]): T {
    return from[this.below(from.length)]!
  }
  /** Those that have luck. */
  some<T>(from: readonly T[], odds: number): readonly T[] {
    return from.filter(() => this.chance(odds))
  }
  /** What any other source of numbers can start from. */
  int32(): number {
    return this.numbers.int32()
  }
}
