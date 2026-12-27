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
/** At least so much has to be written again after a save that was cut off. */
export const CUT_OFF_BYTES = 4 * 1024 * 1024
/** So many pages the program writes to each of two files, in turns. That is enough for a small save and a large one, see `cutOffDisk`. */
export const PAGES = 1400
export const PAGE_BYTES = 4096
/** What the page notes when that went to the disk in long rows. */
export const IN_ROWS = "written again in rows"
