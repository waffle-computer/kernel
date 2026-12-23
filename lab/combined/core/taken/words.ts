import { kernelLayout } from "../../kernel/memory.ts"

export const STORE = kernelLayout({ pages: 160 })
/** What the Workers count, in a memory of its own. */
export enum Count {
  /** Calls that were answered. */
  CALLS = 0,
  /** A fast call won the lock after its Worker was marked. */
  WON = 1,
  /** Somebody had taken the lock over by the time the marked Worker gave it back. */
  TAKEN = 2,
  /** A fast call was changing the tables, and the lock was not with its Worker. */
  WITHOUT = 3,
  REFUSED = 4,
  WORDS = 5,
}
export interface Start {
  readonly memory: SharedArrayBuffer
  readonly counts: SharedArrayBuffer
  readonly number: number
  readonly row: number
  /** How long a marked Worker stands still with the lock, as if the system had put it aside. */
  readonly heldMs: number
}
export const lockOf = (number: number): string => `taken-${number}`
