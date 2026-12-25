/**
 * When a thread may be ended. A thread of Node or Bun can be stopped at any moment. If that happens in a call of the computer that has
 * just opened a file, nobody ever learns the number of its descriptor. So a thread says when it is in such calls, and whoever ends it
 * says so first and waits until it is out.
 */
import { Condemned } from "../../core.ts"

const Word = { IS_BUSY: 0, IS_ENDED: 1 } as const
export const TURN_WORDS = 2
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
    Atomics.store(this.words, Word.IS_BUSY, 1)
    this.isIn = true
    return Atomics.load(this.words, Word.IS_ENDED) === 0
  }
  private end(): void {
    this.isIn = false
    Atomics.store(this.words, Word.IS_BUSY, 0)
  }
}

// For whoever ends it

/** Another thread gets these words. */
export const beginTurns = (words: Int32Array): void => void words.fill(0)
/** Tells the thread to begin no other call. True when it is in none either. */
export function tellToStop(words: Int32Array): boolean {
  Atomics.store(words, Word.IS_ENDED, 1)
  return Atomics.load(words, Word.IS_BUSY) === 0
}
/** Settled once it is out, or when that takes too long: the computer may never answer. */
export async function whenOut(words: Int32Array, limitMs: number): Promise<void> {
  const until = performance.now() + limitMs
  while (Atomics.load(words, Word.IS_BUSY) === 1 && performance.now() < until)
    await new Promise((resolve) => setTimeout(resolve, LOOK_MS))
}
