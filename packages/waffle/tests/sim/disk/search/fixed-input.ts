/** Short histories, most of them with every power cut that matters. */
export const FixedSearch = {
  LAST_GROUP: "last log group",
  LAST_NUMBER: "last file number",
  WIPED_COMMIT: "wiped commit",
  UNFLUSHED_COMMIT: "unflushed commit",
  TREE_WRITTEN_TWICE: "tree written twice",
  LOST_BEGINNING: "lost beginning",
  BIG_COMMIT: "big commit",
  ONLY_LOOKS: "only looks",
  SYNC_WITHOUT_ROOM: "sync without room",
  BIG_FIRST_SAVE: "big first save",
  CHANGE_DURING_SYNC: "change during a sync",
  LAST_SAVE_WITHOUT_ROOM: "last save without room",
  ROOM_AFTER_DELETION: "room after a deletion",
  IDLE_FLUSHES: "idle flushes",
  ONE_MORE_TREE: "one more tree",
  PAGE_WITHOUT_TIME: "page without time",
  YOUNG_FIRST_RECORD: "young first record",
  TORN_MARK: "torn mark",
  DISMISSED_LOSS: "dismissed loss",
  FLUSHES_AHEAD: "flushes ahead",
  AHEAD_WITHOUT_MARK: "ahead without a mark",
  TWO_TORN_RECORDS: "two torn records",
} as const
export type FixedSearch = (typeof FixedSearch)[keyof typeof FixedSearch]
export interface FixedInput {
  readonly search: FixedSearch
}
