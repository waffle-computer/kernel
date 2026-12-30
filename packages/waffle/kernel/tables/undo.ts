/**
 * The one undo log of the shared memory. Whoever changes a word that others may rely on notes its address and its old
 * value first, and then how many words are noted. Addresses count from the start of the whole memory, so that anyone
 * can undo what anyone else left half done, whichever tables it was in and whichever language wrote it.
 */
import { Head, InodeField as I, type Layout } from "./store.ts"

const store = Atomics.store
const EMPTY_LOG = 0

/** Whether `address`, in the whole memory, is a word that is odd while something changes. */
export function isSequenceWord(at: Layout, address: number): boolean {
  const own = address - at.base
  if (own === Head.NAMES || own === Head.MOVED) return true
  return own >= at.inode && own < at.dentry && (own - at.inode) % I.WORDS === I.SEQ
}

/** Let readers in again. Each sequence word that a change opened is in its undo log once. */
export function closeSequences(all: Int32Array, at: Layout, count: number): void {
  const log = at.base + at.undo
  for (let i = 0; i < count; i++) {
    const address = all[log + i * 2]!
    if (isSequenceWord(at, address) && (all[address]! & 1) !== 0)
      store(all, address, all[address]! + 1)
  }
}

/**
 * Put back `count` words, newest first. Readers are let in last: one that comes before a name is back would remember the
 * wrong one for good. Their sequence words move on instead of going back, so no reader takes what it saw for whole.
 */
export function undoAll(all: Int32Array, at: Layout, count: number): void {
  const log = at.base + at.undo
  for (let i = count - 1; i >= 0; i--) {
    const address = all[log + i * 2]!
    if (!isSequenceWord(at, address)) store(all, address, all[log + i * 2 + 1]!)
  }
  for (let i = 0; i < count; i++) {
    const address = all[log + i * 2]!
    if (isSequenceWord(at, address)) store(all, address, all[log + i * 2 + 1]! + 2)
  }
}

/**
 * Whoever held the lock stopped in the middle: undo its change, or finish it when it was already done. Returns how
 * many words were put back, or minus the number of a finished change. Running it twice does no harm.
 */
export function settle(all: Int32Array, at: Layout): number {
  const count = Atomics.load(all, at.base + Head.UNDO)
  if (count < 0) closeSequences(all, at, -count)
  else undoAll(all, at, count)
  store(all, at.base + Head.UNDO, EMPTY_LOG)
  return count
}
