/** What was typed at a terminal and has found no room in the kernel yet. */

/** So much waits on the page. Whoever pastes more has to come back with the rest. */
const MOST = 65_536

/** Takes bytes and answers how many there was room for. */
export type Take = (bytes: Uint8Array) => number
/** Where the keys of a terminal come from. */
export interface Input {
  /** Hands over what fits, and answers whether that was anything. */
  pour(take: Take): boolean
  /** Whether nothing is left that needs room. */
  readonly isEmpty: boolean
}

export class Typed implements Input {
  /** A ring. Most terminals never need it. */
  private bytes = new Uint8Array(0)
  private from = 0
  private count = 0
  private wish: PromiseWithResolvers<void> | undefined

  get isEmpty(): boolean {
    return this.count === 0
  }
  /** Copies what there is room for, and answers how many bytes that is. */
  add(given: Uint8Array): number {
    const taken = given.subarray(0, MOST - this.count)
    if (taken.length === 0) return 0
    if (this.bytes.length === 0) this.bytes = new Uint8Array(MOST)
    const at = (this.from + this.count) % MOST
    const first = Math.min(taken.length, MOST - at)
    this.bytes.set(taken.subarray(0, first), at)
    this.bytes.set(taken.subarray(first), 0)
    this.count += taken.length
    return taken.length
  }
  pour(take: Take): boolean {
    const before = this.count
    while (this.count > 0) {
      const part = this.bytes.subarray(this.from, Math.min(MOST, this.from + this.count))
      const taken = take(part)
      this.from = (this.from + taken) % MOST
      this.count -= taken
      if (taken < part.length) break
    }
    if (this.count === before) return false
    this.goOn()
    return true
  }
  /** Settled when there is room, or when there never will be any. */
  room(): Promise<void> {
    if (this.count < MOST) return Promise.resolve()
    this.wish ??= Promise.withResolvers()
    return this.wish.promise
  }
  /** Forgets everything. Nobody types here any more. */
  end(): void {
    this.bytes = new Uint8Array(0)
    this.count = 0
    this.goOn()
  }
  private goOn(): void {
    this.wish?.resolve()
    this.wish = undefined
  }
}
