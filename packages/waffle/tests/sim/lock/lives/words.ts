/** The words that only change under the lock. */
import { BLOCK_BYTES, Head, WORD_BYTES } from "../../../kernel/core.ts"
import { AT } from "../tables.ts"

/** Words of the last block of memory, which nobody asks for here. They only change together. */
export const FIRST = (AT.blockBytes + (AT.blocks - 1) * BLOCK_BYTES) / WORD_BYTES
export const SECOND = FIRST + 1
const COUNT = AT.base + Head.UNDO
/** The undo log, and after it the names, files, handles and the table of pages. */
const [LOG, CONTENTS] = [AT.base + AT.undo, AT.base + AT.page] as const
/** The two words, the tables of files, and the undo log with its count. The disk Worker's own words are not among them. */
export const isGuarded = (address: number): boolean =>
  address === FIRST ||
  address === SECOND ||
  address === COUNT ||
  (address >= LOG && address < CONTENTS)
