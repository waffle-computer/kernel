/** The words that only change under the lock. */
import { AT } from "../tables.ts"
import { COUNT, FIRST, SECOND } from "../pair.ts"

/** The undo log, and after it the names, files, handles and the table of pages. */
const [LOG, CONTENTS] = [AT.base + AT.undo, AT.base + AT.page] as const
/** The two words, the tables of files, and the undo log with its count. The disk Worker's own words are not among them. */
export const isGuarded = (address: number): boolean =>
  address === FIRST ||
  address === SECOND ||
  address === COUNT ||
  (address >= LOG && address < CONTENTS)
