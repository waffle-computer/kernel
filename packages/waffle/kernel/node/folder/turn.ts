/**
 * When a thread may be ended. A thread of Node or Bun can be stopped at any moment. If that happens in a call of the computer that has
 * just opened a file, nobody ever learns the number of its descriptor. So a thread says when it is in such calls, and whoever ends it
 * says so first and waits until it is out.
 */
import { Condemned } from "../../core.ts"

export const Word = { IS_BUSY: 0, IS_ENDED: 1 } as const
export const TURN_WORDS = 2
/** What a word says. A thread begins with `NO` in both. */
export const Said = { NO: 0, YES: 1 } as const
const LOOK_MS = 1

/** For the thread. */
export class Turn {
  private isIn = false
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
/** Settled once `isSo` answers true, or when that takes too long: the computer may never answer. */
export async function whenSo(isSo: () => boolean, limitMs: number): Promise<void> {
  const until = performance.now() + limitMs
  while (!isSo() && performance.now() < until)
    await new Promise((resolve) => setTimeout(resolve, LOOK_MS))
}
