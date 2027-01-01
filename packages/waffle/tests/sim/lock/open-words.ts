/** What a change opens for itself and has to close again before anybody else gets the lock. */
import { Head, InodeField, LOCK_OWNER } from "../../../kernel/tables/store.ts"
import { isSequenceWord } from "../../../kernel/tables/undo.ts"
import { AT } from "./tables.ts"

const LOCK = AT.base + Head.LOCK
const UNDO = AT.base + Head.UNDO
const OF_NAMES = [AT.base + Head.NAMES, AT.base + Head.MOVED] as const
const FIRST_SEQUENCE = AT.base + AT.inode + InodeField.SEQ
const END_OF_INODES = AT.base + AT.dentry

type Peek = (address: number) => number
const isFree = (lock: number): boolean => (lock & LOCK_OWNER) === 0

/**
 * The first word that says that a change is not over, if there is one. Whoever opened it may be gone and says nothing more, so this
 * looks into the memory, and does not go by the stores that one actor has heard of. It looks at all rows: a change that took a new one
 * and was put back leaves it behind the last one in use.
 */
function openWord(peek: Peek): number | undefined {
  if (peek(UNDO) !== 0) return UNDO
  const ofNames = OF_NAMES.find((address) => (peek(address) & 1) !== 0)
  if (ofNames !== undefined) return ofNames
  for (let address = FIRST_SEQUENCE; address < END_OF_INODES; address += InodeField.WORDS)
    if ((peek(address) & 1) !== 0) return address
  return undefined
}
/**
 * Readers wait for as long as a sequence word is odd, and whoever takes over the lock undoes what the undo list names. So while
 * nobody has the lock every one of these words is even and the list is empty. The lock of somebody who is gone is not free: the
 * page gives it back, once it has repaired what was left.
 *
 * This is for a word that has just changed from `old` to what the memory says, and answers which one is wrong. It looks when the lock
 * becomes free, when somebody takes it from there, and at each of these words that changes in between.
 */
export function leftOpen(address: number, old: number, peek: Peek): number | undefined {
  const isLock = address === LOCK
  if (!isLock && address !== UNDO && !isSequenceWord(AT, address)) return undefined
  if (!isFree(peek(LOCK)) && !(isLock && isFree(old))) return undefined
  return openWord(peek)
}
