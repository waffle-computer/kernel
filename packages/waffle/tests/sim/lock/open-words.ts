/** What a change opens for itself and has to close again before it gives the lock back. */
import { Head, LOCK_OWNER } from "../../../kernel/tables/store.ts"
import { isSequenceWord } from "../../../kernel/tables/undo.ts"
import { AT } from "./tables.ts"

const LOCK = AT.base + Head.LOCK
const UNDO = AT.base + Head.UNDO

/**
 * Readers wait for as long as a sequence word is odd, and whoever takes over the lock undoes what the undo list names. So while
 * nobody has the lock every one of these words is even and the list is empty. The lock of somebody who is gone is not free: the
 * page gives it back, once it has repaired what was left.
 */
export class OpenWords {
  private readonly odd = new Set<number>()
  private isTaken = false
  private noted = 0
  /** The word that is wrong once this is stored, if there is one. */
  stored(address: number, now: number): number | undefined {
    if (address === LOCK) this.isTaken = (now & LOCK_OWNER) !== 0
    else if (address === UNDO) this.noted = now
    else if (!isSequenceWord(AT, address)) return undefined
    else if ((now & 1) === 0) this.odd.delete(address)
    else this.odd.add(address)
    if (this.isTaken) return undefined
    if (this.noted !== 0) return UNDO
    return this.odd.values().next().value
  }
}
