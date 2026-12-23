import type { DiskSetup } from "../page/disk-messages.ts"

/** Get in line for the volume. Its file has a random name, which no tab from before a clear knows. */
export interface LineUp {
  readonly volume: string
  readonly file: string
}
/**
 * `withdraw` leaves the line and `back` gets in again, both only while this Worker has a system and has given its file up. What
 * else the page wants goes through the store, because this Worker sleeps and reads no messages.
 */
export type ToDisk =
  | { readonly lineUp: LineUp }
  | { readonly mount: DiskSetup }
  | { readonly withdraw: true }
  | { readonly back: true }
export const DiskNews = {
  /** It has the lock, but a tab that has ended still has the file. */
  WAITING: "waiting",
  /** It has the lock and the file. No other tab leads. */
  MINE: "mine",
  MOUNTED: "mounted",
  /** The site's data was cleared while this tab waited. */
  CLEARED: "cleared",
  FAILED: "failed",
} as const
export type DiskNews = (typeof DiskNews)[keyof typeof DiskNews]
export interface FromDisk {
  readonly news: DiskNews
  readonly error?: string
  /** `Date.now()` when the lock came, and when the file was open. */
  readonly lockAt?: number
  readonly openAt?: number
  /** How long the mount itself took. */
  readonly mountMs?: number
}
