/** What the suite and its page agree on for a page that is left, see `kept.ts` and `kept-start.ts`. */

/** The page that somebody goes on to. From the first of these the way leads back at once. */
export const Elsewhere = { GoesBack: "?after-kept-page", Stays: "?instead-of-kept-page" } as const
export type Elsewhere = (typeof Elsewhere)[keyof typeof Elsewhere]
/** Which Worker is only just starting when the page is left, as `createRuntime` calls it. */
export const Starting = { Program: "program", Disk: "disk" } as const
export type Starting = (typeof Starting)[keyof typeof Starting]
/** What the page notes when the start that it was left in has failed. */
export const GIVEN_UP = "given up"
export interface StartPlan {
  readonly volume: string
  readonly starting: Starting
  readonly where: Elsewhere
}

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
