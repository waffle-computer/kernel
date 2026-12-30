/**
 * When a thread may be ended. A thread of Node or Bun can be stopped at any moment. If that happens in a call of the computer that has
 * just opened a file, nobody ever learns the number of its descriptor. So a thread says when it is in such calls, and whoever ends it
 * says so first and waits until it is out. A call can take too long for that. So the thread also notes which files it is using, and what
 * it had of them is given back once it is gone.
 */
import { Condemned } from "../../tables/process.ts"

export const Word = {
  IS_BUSY: 0,
  IS_ENDED: 1,
  /** The descriptor that the thread closes after the one that it is closing now, plus one. */
  NEXT: 2,
  /** The first of the rows of the table in which the thread is counted right now, each plus one. */
  ROWS: 3,
} as const
/** More than any call uses at a time. */
const MOST_ROWS = 8
export const TURN_WORDS = Word.ROWS + MOST_ROWS
/** What one of the first two words says. A thread begins with `NO` in both, with nothing to close, and with no row. */
export const Said = { NO: 0, YES: 1 } as const
const NO_FILE = 0
const NO_ROW = 0
const LOOK_MS = 1

/** For the thread. */
export class Turn {
  private isIn = false
  private rows = 0
  constructor(private readonly words: Int32Array) {}
  /** Nobody ends this thread while `work` runs. Throws when somebody has said that he will. */
  during<Result>(work: () => Result): Result {
    if (this.isIn) return work()
    try {
      if (!this.begin()) throw new Condemned("this thread was told to stop")
      return work()
    } finally {
      this.end()
    }
  }
  /** The same for what whoever ends the thread does in its place. So nothing happens when he has said that he will. */
  duringIfAllowed(work: () => void): void {
    if (this.isIn) return work()
    try {
      if (this.begin()) work()
    } finally {
      this.end()
    }
  }
  /** The thread is counted in this row now. If it ends before `countedOut`, whoever ends it counts it out. */
  countedIn(row: number): void {
    Atomics.store(this.words, Word.ROWS + this.rows++, row + 1)
  }
  /** Not in the last one any more. Before it counts itself out, so that nobody ever does it a second time. */
  countedOut(): void {
    Atomics.store(this.words, Word.ROWS + --this.rows, NO_ROW)
  }
  /**
   * Closes the descriptors of a file with `close`. It has a second one when a program has changed whether it writes at the end. Nobody
   * else knows of them any more. So if the computer never comes back from the first one, whoever ends the thread closes the second one.
   * Answers 0, or the first errno of the two.
   */
  closes([first, second]: readonly number[], close: (file: number) => number): number {
    if (first === undefined) return 0
    if (second === undefined) return close(first)
    Atomics.store(this.words, Word.NEXT, second + 1)
    const result = close(first)
    // Before it is closed, so that nobody ever does it a second time.
    Atomics.store(this.words, Word.NEXT, NO_FILE)
    const other = close(second)
    return result || other
  }
  private begin(): boolean {
    // One of the two sees what the other one has said.
    Atomics.store(this.words, Word.IS_BUSY, Said.YES)
    this.isIn = true
    return Atomics.load(this.words, Word.IS_ENDED) === Said.NO
  }
  private end(): void {
    this.isIn = false
    Atomics.store(this.words, Word.IS_BUSY, Said.NO)
  }
}

// For whoever ends it

/** Another thread gets these words. */
export const beginTurns = (words: Int32Array): void => void words.fill(Said.NO)
/** Tells the thread to begin no other call. True when it is in none either. */
export function tellToStop(words: Int32Array): boolean {
  Atomics.store(words, Word.IS_ENDED, Said.YES)
  return isOut(words)
}
/** Whether the thread is in no call of the computer now. */
export const isOut = (words: Int32Array): boolean => Atomics.load(words, Word.IS_BUSY) === Said.NO
/** The rows in which a thread was counted when it ended. */
export const rowsIn = (words: Int32Array): readonly number[] =>
  Array.from(words.subarray(Word.ROWS))
    .filter((row) => row !== NO_ROW)
    .map((row) => row - 1)
/** The descriptor that a thread had still to close when it ended. */
export function nextIn(words: Int32Array): readonly number[] {
  const next = Atomics.load(words, Word.NEXT)
  return next === NO_FILE ? [] : [next - 1]
}
/** Settled once `isSo` answers true, or when that takes too long: the computer may never answer. */
export async function whenSo(isSo: () => boolean, limitMs: number): Promise<void> {
  const until = performance.now() + limitMs
  while (!isSo() && performance.now() < until)
    await new Promise((resolve) => setTimeout(resolve, LOOK_MS))
}
