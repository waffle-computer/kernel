/** Random choices that are the same each time, for one seed. */
export class Dice {
  constructor(private state: number) {}
  below(n: number): number {
    this.state = (Math.imul(this.state, 0x6c078965) + 0x3039) | 0
    const mixed = Math.imul(this.state ^ (this.state >>> 16), 0x45d9f3b)
    return ((mixed ^ (mixed >>> 15)) >>> 0) % n
  }
  of<T>(list: readonly T[]): T {
    return list[this.below(list.length)]!
  }
  rarely(n: number): boolean {
    return this.below(n) === 0
  }
  /** Of any size, so that there are numbers with few digits too. */
  number(): number {
    return this.below(2 ** (1 + this.below(30)))
  }
  bytes(most: number): Uint8Array {
    const odd = [0, 0x0a, 0x5c, 0x28, 0x80, 0xff]
    return Uint8Array.from({ length: this.below(most + 1) }, () =>
      this.rarely(6) ? this.of(odd) : 0x20 + this.below(90),
    )
  }
}
