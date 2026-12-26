/** The words that only change under the lock. */
import { HandleField } from "../../../kernel/core.ts"
import { AT } from "../tables.ts"
import { COUNT, FIRST, SECOND } from "../pair.ts"

const [HANDLES, END_OF_HANDLES] = [
  AT.base + AT.handle,
  AT.base + AT.handle + AT.handles * HandleField.WORDS,
] as const
/** The handle whose row says at this address which file it has, or 0 when it has none. No handle has the number 0. */
export function handleAt(address: number): number {
  if (address < HANDLES || address >= END_OF_HANDLES) return 0
  const [row, field] = [address - HANDLES, HandleField.WORDS]
  return row % field === HandleField.INODE ? Math.floor(row / field) : 0
}
/** The undo log, and after it the names, files, handles and the table of pages. */
const [LOG, CONTENTS] = [AT.base + AT.undo, AT.base + AT.page] as const
/** The two words, the tables of files, and the undo log with its count. The disk Worker's own words are not among them. */
export const isGuarded = (address: number): boolean =>
  address === FIRST ||
  address === SECOND ||
  address === COUNT ||
  (address >= LOG && address < CONTENTS)
