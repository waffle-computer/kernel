/** What the leading page lets its followers do with a terminal. */
export const GrantMode = {
  NONE: "none",
  WATCH: "watch",
  WRITE: "write",
} as const
export type GrantMode = (typeof GrantMode)[keyof typeof GrantMode]

/** What a follower's reader of one terminal got. */
export interface ReaderWatch {
  read(text: string): void
  ended(): void
}

/** What the simulation hears of a page's terminals, each at the moment the page itself does. */
export interface DeskWatch {
  granted(title: string, mode: GrantMode): void
  /** The terminal took `text`. `isLocal` for what was typed in the leading page. */
  accepted(title: string, text: string, isLocal: boolean): void
  resized(title: string, cols: number, rows: number): void
  /** The page follows, and sees the terminal `title`. */
  shown(title: string): ReaderWatch
}
