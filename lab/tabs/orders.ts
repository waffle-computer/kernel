/** The words that a page and its disk Worker share, because that Worker sleeps and reads no messages. */
export const OrderWord = {
  /** What the page wants, one of `Order`. */
  ORDER: 0,
  /** 1 once everything is saved after an order. The page waits for it when it is left. */
  SAVED: 1,
  WORDS: 2,
} as const
/** What the page wants of its disk Worker. */
export const Order = {
  NONE: 0,
  /** Save, close the file, let the lock go, and wait for the message `back`. */
  AWAY: 1,
  /**
   * The storage is gone or was started again, and the page is finding out which. Come back to the event loop and touch nothing:
   * Firefox does not finish a clear before this Worker has heard that its file is closed. The message `reopen` says to go on.
   */
  PAUSE: 2,
  /** Save, close, let go, for good. */
  END: 3,
  /** The site's data is gone: come back at once and touch nothing. */
  CLEARED: 4,
} as const
export type Order = (typeof Order)[keyof typeof Order]

/** Get in line for the volume. */
export interface LineUp {
  readonly volume: string
  /** The volume's file, which has a random name. */
  readonly file: string
  readonly orders: SharedArrayBuffer
}
export const DiskNews = {
  /** It has the lock, but a tab that has ended still has the file. */
  WAITING: "waiting",
  /** It has the lock and the file. No other tab leads. */
  MINE: "mine",
  MOUNTED: "mounted",
  AWAY: "away",
  /** The file is open again and nobody else has written. */
  BACK: "back",
  /** Another tab has written. This tab has the file now, but its programs must end. */
  SUPERSEDED: "superseded",
  ENDED: "ended",
  /** The site's data was cleared while this tab waited. */
  CLEARED: "cleared",
  /** Nobody has the volume any more, for the reason given. */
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
