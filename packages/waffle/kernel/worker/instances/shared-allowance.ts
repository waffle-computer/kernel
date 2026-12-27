/**
 * How much the shared memories of programs with threads may still take. A Worker makes such a memory at once, and only the page
 * knows what is left of its limit. No engine surely gives one back, so the answer has to come before there is one. The page
 * writes what all of them may have, and a Worker writes what it takes before it makes one.
 *
 * A Worker can also keep room for a memory that a process may need soon, see `Promises`. One that is ended in the middle of that can
 * leave less than there is, but never more.
 */
import { MAX_WORKERS } from "../../core.ts"

enum Word {
  /** What all these memories may have together. Only the page writes it. */
  ALLOWED = 0,
  /** What they have, and what is kept for some. */
  TAKEN = 1,
  WORKERS = 2,
}
/** What each Worker keeps. When it is lost, the page gives that back. */
enum Kept {
  /** Of `TAKEN`. */
  MOST = 0,
  /** How much larger all shared memories get when that is used. */
  PAGES = 1,
  WORDS = 2,
}
const NOTHING_KEPT = 0
const keptBy = (worker: number, word: Kept): number => Word.WORKERS + worker * Kept.WORDS + word

/** For a page without a limit. */
export const UNLIMITED = 0x7fffffff

export const makeAllowance = (): Int32Array<SharedArrayBuffer> =>
  new Int32Array(
    new SharedArrayBuffer(keptBy(MAX_WORKERS, Kept.MOST) * Int32Array.BYTES_PER_ELEMENT),
  )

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
  /** Nothing came of them. */
  giveBack(pages: number): void {
    Atomics.sub(this.words, Word.TAKEN, pages)
  }
  private fits(all: number): boolean {
    return all <= Atomics.load(this.words, Word.ALLOWED)
  }

  /** `worker` keeps room for a memory that may have `most` pages and has `pages` at first. False when there is none. */
  keep(worker: number, most: number, pages: number): boolean {
    if (!this.take(most)) return false
    Atomics.add(this.words, keptBy(worker, Kept.MOST), most)
    Atomics.add(this.words, keptBy(worker, Kept.PAGES), pages)
    return true
  }
  keepNoMore(worker: number, most: number, pages: number): void {
    Atomics.sub(this.words, keptBy(worker, Kept.PAGES), pages)
    this.spend(worker, most)
    this.giveBack(most)
  }
  /** There is a memory with `most` pages now, for which `worker` had kept them. */
  spend(worker: number, most: number): void {
    Atomics.sub(this.words, keptBy(worker, Kept.MOST), most)
  }
  /** For the page, once `worker` is gone. */
  lose(worker: number): void {
    Atomics.store(this.words, keptBy(worker, Kept.PAGES), NOTHING_KEPT)
    this.giveBack(Atomics.exchange(this.words, keptBy(worker, Kept.MOST), NOTHING_KEPT))
  }
  /** How much larger all shared memories get when all that is kept is used. */
  get kept(): number {
    let pages = 0
    for (let worker = 0; worker < MAX_WORKERS; worker++)
      pages += Atomics.load(this.words, keptBy(worker, Kept.PAGES))
    return pages
  }
}
/** One for a page without a limit. */
export function unlimited(): SharedAllowance {
  const allowance = new SharedAllowance(makeAllowance())
  allowance.allow(UNLIMITED)
  return allowance
}
