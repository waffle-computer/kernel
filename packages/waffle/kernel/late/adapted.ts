/**
 * The files whose programs bring JavaScript of their own, each with the number of the adapter that the page gave it. A file
 * counts for as long as it has exactly the contents that the page put there. A link leads to the same file. A copy is another
 * file, and one that somebody has written to has other contents, so neither gets the adapter.
 *
 * All Workers map this one table, for the same reason as `Vouched`: a message could still be on its way to a Worker that computes.
 */
import type { ProgramFacts } from "../worker/task/program-facts.ts"
import { type Stat, Time } from "../tables/files.ts"
import { nsAt } from "../../store/time.ts"

/** No adapter has this number. */
export const NO_ADAPTER = 0
const MOST_FILES = 128

/** So many rows were used at some time. */
const COUNT = 0
const ROWS = 1
enum Row {
  /** `NO_ADAPTER` while the row is free or not whole. */
  Adapter = 0,
  Volume = 1,
  File = 2,
  /** When the contents changed last: which contents they are, see `Time.CONTENTS`. */
  Contents = 3,
  WORDS = 5,
}
export type AdaptedFile = Pick<Stat, "volume" | "ino" | "times">
/** As a Worker finds one that is to start. */
type StartedFile = Pick<ProgramFacts, "volume" | "ino" | "version">

export const makeAdapted = (): SharedArrayBuffer =>
  new SharedArrayBuffer((ROWS + MOST_FILES * Row.WORDS) * Int32Array.BYTES_PER_ELEMENT)

export class Adapted {
  private readonly words: Int32Array
  constructor(buffer: SharedArrayBuffer) {
    this.words = new Int32Array(buffer)
  }
  /**
   * Only the page does this, and before the file has contents that could run. Answers how to take it back, or nothing when there
   * is no room for one more file.
   */
  add({ volume, ino, times }: AdaptedFile, adapter: number): (() => void) | undefined {
    const { words } = this
    const index = this.freeRow()
    if (index === MOST_FILES) return undefined
    const at = rowAt(index)
    words[at + Row.Volume] = volume
    words[at + Row.File] = ino
    words.set(times.subarray(Time.CONTENTS, Time.CONTENTS + 2), at + Row.Contents)
    // Whoever sees the adapter sees the whole row.
    Atomics.store(words, at + Row.Adapter, adapter)
    if (index === words[COUNT]) Atomics.store(words, COUNT, index + 1)
    let isThere = true
    return () => {
      if (isThere) Atomics.store(words, at + Row.Adapter, NO_ADAPTER)
      isThere = false
    }
  }
  private freeRow(): number {
    const { words } = this
    const count = words[COUNT]!
    for (let index = 0; index < count; index++)
      if (words[rowAt(index) + Row.Adapter] === NO_ADAPTER) return index
    return count
  }
  /** The number of the adapter that this file has, or `NO_ADAPTER`. */
  of(file: StartedFile): number {
    const { words } = this
    const count = Atomics.load(words, COUNT)
    for (let index = 0; index < count; index++) {
      const at = rowAt(index)
      const adapter = Atomics.load(words, at + Row.Adapter)
      if (adapter === NO_ADAPTER || !isSame(words, at, file)) continue
      // The page may have given the row to another file meanwhile.
      if (Atomics.load(words, at + Row.Adapter) === adapter) return adapter
    }
    return NO_ADAPTER
  }
}
const rowAt = (index: number): number => ROWS + index * Row.WORDS
const isSame = (words: Int32Array, at: number, { volume, ino, version }: StartedFile): boolean =>
  words[at + Row.File] === ino &&
  words[at + Row.Volume] === volume &&
  nsAt(words, at + Row.Contents) === version
