/**
 * How much the shared memories of programs with threads may still take. A Worker makes such a memory at once, and only the page
 * knows what is left of its limit. No engine surely gives one back, so the answer has to come before there is one. The page
 * writes what all of them may have, and a Worker writes what it takes before it makes one.
 */
enum Word {
  /** What all these memories may have together. Only the page writes it. */
  ALLOWED = 0,
  /** What they have. Only Workers write it. */
  TAKEN = 1,
  WORDS = 2,
}
/** For a page without a limit. */
export const UNLIMITED = 0x7fffffff

export const makeAllowance = (): Int32Array<SharedArrayBuffer> =>
  new Int32Array(new SharedArrayBuffer(Word.WORDS * Int32Array.BYTES_PER_ELEMENT))

/** All numbers are in pages of 64 KiB, and count the most that a memory may become. */
export class SharedAllowance {
  constructor(private readonly words: Int32Array) {}

  allow(pages: number): void {
    Atomics.store(this.words, Word.ALLOWED, Math.max(0, Math.min(pages, UNLIMITED)))
  }
  has(pages: number): boolean {
    return this.fits(Atomics.load(this.words, Word.TAKEN) + pages)
  }
  /** False when so many are not left. Two Workers never get the same ones. */
  take(pages: number): boolean {
    const { words } = this
    for (;;) {
      const taken = Atomics.load(words, Word.TAKEN)
      if (!this.fits(taken + pages)) return false
      if (Atomics.compareExchange(words, Word.TAKEN, taken, taken + pages) === taken) return true
    }
  }
  /** The engine made nothing of them. */
  giveBack(pages: number): void {
    Atomics.sub(this.words, Word.TAKEN, pages)
  }
  private fits(all: number): boolean {
    return all <= Atomics.load(this.words, Word.ALLOWED)
  }
}
