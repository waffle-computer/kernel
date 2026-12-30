/** Two words that only change together, under the lock, and what is noted of a change that code in Rust makes to them. */
import { BLOCK_BYTES, DISK_OWNER, WORD_BYTES } from "../../../kernel/tables/layout.ts"
import { Head } from "../../../kernel/tables/store.ts"
import { AT, TABLES_BYTES } from "./tables.ts"
import { LOCK, LockWatch } from "./watch.ts"

/** Words of the last block of memory, which nobody asks for here. */
export const FIRST = (AT.blockBytes + (AT.blocks - 1) * BLOCK_BYTES) / WORD_BYTES
export const SECOND = FIRST + 1
/** How many words are in the undo log. */
export const COUNT = AT.base + Head.UNDO
/** With the core in Rust: what the last change of each of them has found in the two words, and how many it has begun. */
const [SEEN, SEEN_WORDS] = [FIRST + 4, 4] as const
const TIMES = 2
/** After the last Worker for programs come the page and the disk Worker. */
const OWNERS = DISK_OWNER + 1
/** For whoever has this number in the kernel. */
export const seenBy = (worker: number): number => SEEN + worker * SEEN_WORDS
/** Whether this word counts the changes that a Worker has begun, and where what it has found begins then. */
export function foundAt(address: number): number | undefined {
  const word = address - SEEN
  if (word < 0 || word >= OWNERS * SEEN_WORDS || word % SEEN_WORDS !== TIMES) return undefined
  return address - TIMES
}
export function namePair(address: number): string | undefined {
  if (address === FIRST) return "first"
  return address === SECOND ? "second" : undefined
}
const NAMES = AT.base + Head.NAMES
const END_OF_TABLES = TABLES_BYTES / WORD_BYTES
/** Each Worker has some room for its calls in Rust there. */
export const isBehindTables = (address: number): boolean => address >= END_OF_TABLES

/** Such code can't say anything itself. */
export abstract class PairWatch extends LockWatch {
  /** Until the change is whole, or the lock is given back without it. */
  private found: readonly [first: number, second: number, names: number] | undefined
  /** Somebody has the lock and has found this. */
  protected abstract enters(first: number, second: number): void
  /** The change is made, and the lock not given back yet. */
  protected abstract leaves(): void
  override stored(address: number, old: number, now: number): void {
    super.stored(address, old, now)
    this.begins(address)
    if (address === COUNT && now === 0) this.ends()
  }
  override changed(address: number, old: number, now: number): void {
    super.changed(address, old, now)
    if (address === LOCK) this.found = undefined
  }
  private begins(address: number): void {
    const { watching } = this
    const at = foundAt(address)
    if (at === undefined) return
    const [first, second] = [watching.peek(at), watching.peek(at + 1)]
    this.found = [first, second, watching.peek(NAMES)]
    this.enters(first, second)
    watching.atRisk()
  }
  /** Nothing is left to undo. The change is made when both words say so, or the names, which only the disk Worker changes. */
  private ends(): void {
    const { found, watching } = this
    this.found = undefined
    if (!found) return
    const [first, second, names] = found
    const isPairMade = watching.peek(FIRST) === first + 1 && watching.peek(SECOND) === second + 1
    if (isPairMade || watching.peek(NAMES) !== names) this.leaves()
  }
}
