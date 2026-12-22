/** The Workers of a page's filesystem, and what the simulation hears of it. */
export interface PageStorage {
  readonly kernel: () => Worker
  readonly opfsIo: () => Worker
  /** The page's filesystem is open, for the first time since it was made. */
  opened(): void
}
