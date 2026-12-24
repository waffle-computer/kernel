/** Short histories in which every power cut that matters is tried. */
export const FixedSearch = {
  WIPED_COMMIT: "wiped commit",
  UNFLUSHED_COMMIT: "unflushed commit",
  TREE_WRITTEN_TWICE: "tree written twice",
  LOST_BEGINNING: "lost beginning",
  BIG_COMMIT: "big commit",
  ONLY_LOOKS: "only looks",
  SYNC_WITHOUT_ROOM: "sync without room",
} as const
export type FixedSearch = (typeof FixedSearch)[keyof typeof FixedSearch]
export interface FixedInput {
  readonly search: FixedSearch
}
