import type { DiskSetup } from "../page/disk-messages.ts"
import type { VolumeRecord } from "./record.ts"

/** Get in line for the volume. Its file has a random name, which no tab from before a clear knows. */
export interface LineUp extends VolumeRecord {
  readonly volume: string
  /** A random text. The disk Worker holds the Web Lock of that name as long as it lives. */
  readonly life: string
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
  /** It holds the lock of its life, so from now on the page hears when it ends. */
  HERE: "here",
  /** It has the lock, but a tab that has ended still has the file. */
  WAITING: "waiting",
  /** It has the lock and the file. No other tab leads. */
  MINE: "mine",
  MOUNTED: "mounted",
  /** Something that programs changed is not saved, and nothing is under way that would save it. `refusal` says why. */
  UNSAVED: "unsaved",
  /** That is over. */
  SAVES: "saves",
  /** The site's data was cleared while this tab waited. */
  CLEARED: "cleared",
  /** It can't go on, and neither can what runs on it. */
  FAILED: "failed",
} as const
export type DiskNews = (typeof DiskNews)[keyof typeof DiskNews]
export interface FromDisk {
  readonly news: DiskNews
  readonly error?: string
  /** The error of a disk that did not take the changes, or 0 when they were made after the file was given up. */
  readonly refusal?: number
  /** `Date.now()` when the lock came, and when the file was open. */
  readonly lockAt?: number
  readonly openAt?: number
  /** How long the mount itself took. */
  readonly mountMs?: number
}
