/** What the page asks of `stuck-worker.ts`, and what that says once it has what it was told to take. */
export const STUCK = { Lock: "stuck with the lock", File: "stuck with a mapped file" } as const
export type Stuck = (typeof STUCK)[keyof typeof STUCK]

/** What the Worker writes into the mapped file once it has that for itself. Nobody else has these bytes. */
export const HELD_TEXT = "written while it was held"
export enum HoldWord {
  /** The Worker that takes the file. The page asks all of them, because it doesn't know which one can. */
  Taker,
  /** Not 0 once the file may go. */
  Over,
  Count,
}
/** The page wants one Worker to take the mapped file, and to keep it until `Over`. The buffer has a `HoldWord` each. */
export interface TakeFile {
  readonly takeFile: SharedArrayBuffer
  /** Then the Worker computes, and doesn't look at `Over`. */
  readonly isForEver: boolean
}
