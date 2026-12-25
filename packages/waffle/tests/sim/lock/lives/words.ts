/** The words that only change under the lock. */
import { BLOCK_BYTES, Head, MAX_WORKERS, WORD_BYTES } from "../../../kernel/core.ts"
import { AT } from "../tables.ts"

/** Words of the last block of memory, which nobody asks for here. They only change together. */
export const FIRST = (AT.blockBytes + (AT.blocks - 1) * BLOCK_BYTES) / WORD_BYTES
export const SECOND = FIRST + 1
export const COUNT = AT.base + Head.UNDO
/** The undo log, and after it the names, files, handles and the table of pages. */
const [LOG, CONTENTS] = [AT.base + AT.undo, AT.base + AT.page] as const
/** With the core in Rust: what each Worker's last change has found in the two words, and how many it has begun. */
const [SEEN, SEEN_WORDS] = [FIRST + 4, 4] as const
const TIMES = 2
export const seenBy = (worker: number): number => SEEN + worker * SEEN_WORDS
/** Whether this word counts the changes that a Worker has begun, and where what it has found begins then. */
export function foundAt(address: number): number | undefined {
  const word = address - SEEN
  if (word < 0 || word >= MAX_WORKERS * SEEN_WORDS || word % SEEN_WORDS !== TIMES) return undefined
  return address - TIMES
}
/** The two words, the tables of files, and the undo log with its count. The disk Worker's own words are not among them. */
export const isGuarded = (address: number): boolean =>
  address === FIRST ||
  address === SECOND ||
  address === COUNT ||
  (address >= LOG && address < CONTENTS)
