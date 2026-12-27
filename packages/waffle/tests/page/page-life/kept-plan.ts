/** What the suite and its page agree on for a page that is left in the middle of a save, see `kept.ts`. */

/** What a page does once somebody has gone back to it. */
export const Next = {
  Saves: "saves",
  Ends: "ends",
  /** In the middle of the save that makes up for the first one. The time after that it saves. */
  IsLeftAgain: "is left again",
} as const
export type Next = (typeof Next)[keyof typeof Next]
export interface Plan {
  readonly volume: string
  readonly next: Next
  /** How long the disk rests after each write once the page is back for good. */
  readonly restMs: number
}
/** So much has been written when the save is cut off. */
export const CUT_OFF_BYTES = 4 * 1024 * 1024
/** So many pages the program writes to each of two files, in turns. That is more. */
export const PAGES = 1400
export const PAGE_BYTES = 4096
