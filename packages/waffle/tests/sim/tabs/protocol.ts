/** What a simulated page and its disk Worker have in common, and what they tell the suite. */
import type { WorkspacePresence } from "../../../kernel/page/types/tabs.ts"
import { Head, InodeField } from "../../../kernel/tables/store.ts"
import type { KernelLayout } from "../../../kernel/tables/memory.ts"

export const WORKSPACE = "shared"

/** The words that a page and its disk Worker talk through. Of the tables behind them there are only two inodes here. */
const WORDS = Head.LOADS
const INODES = 2
const ALL_WORDS = WORDS + INODES * InodeField.WORDS
/** So many pages that no save is ever hurried because too many of them have changed. */
const PAGES = 1 << 20
/** So long a page waits for a file that somebody else still has open, in ms. */
export const HANDOFF_MS = 5000
export const AT = {
  base: 0,
  undo: WORDS,
  pages: PAGES,
  inode: WORDS,
  inodes: INODES,
  bytes: ALL_WORDS * Int32Array.BYTES_PER_ELEMENT,
} as unknown as KernelLayout

type State = WorkspacePresence["state"]

/** What the suite hears of a page. It runs in the page's own turn. */
interface PageHears {
  /** `lease`: whether the page has one now. */
  changed(state: State, hasLease: boolean): void
  /** The app's start is called. */
  starts(): void
  /** It has answered. */
  ready(): void
  /** The runtime has its files, and talks to its disk Worker through these words. */
  opens(words: Int32Array): void
  /** A lease has ended, or nobody waits for a start any more. */
  over(what: Over, reason: unknown): void
}
export const Over = { Lease: "lease", Start: "start" } as const
export type Over = (typeof Over)[keyof typeof Over]

export interface PageSetup {
  /** The page gives its volume up when it is hidden, as on a phone. */
  readonly parks: boolean
  /** So long the runtime needs once it has its files. */
  readonly installMs: number
  readonly databases: Pick<IDBFactory, "open" | "databases">
  startDisk(): Worker
  readonly hears: PageHears
}
export interface DiskSetup {
  /** So long the device takes for the next piece of work. */
  workMs(): number
  /** Whether it is at work on a save. */
  saving(isSaving: boolean): void
  /** Its page has heard that it is there, and it has the answer. */
  heard(): void
  /** Whether it waits in the middle of a task, where the browser can't reach it. */
  sleeps(isAsleep: boolean): void
}
