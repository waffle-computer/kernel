/** The kernel's core for tests: all that `kernel/core.ts` has, and what only tests need. */
export * from "../../kernel/core.ts"
export { type FiveCalls } from "../../../../lab/combined/core/five.ts"
export {
  BLOCK_BASE,
  BLOCK_BYTES,
  COMMAND_BASE,
  COMMAND_WORDS,
  FD_FILE,
  FILE_BASE,
  FILE_PATH_ONLY,
  FIRST_PID,
  Kept,
  LAST_PID,
  MAX_FDS,
  MAX_FILES,
  MODULE_BASE,
  MOST_PIPES,
  MOST_PROCS,
  ROOT_UID,
  SMALL_PIPE_BYTES,
  TERMINAL_BASE,
  W,
  WORD_BYTES,
  WORKER_BASE,
  WorkerState,
  isStored,
} from "../../../../lab/combined/kernel/layout.ts"
export {
  BUCKET_NAMES,
  DIRECT_PAGES,
  DentryField,
  DentryFlag,
  END,
  HAS_SOURCE,
  HandleField,
  INLINE_NAME_WORDS,
  InodeField,
  LAST_COOKIE,
  LAST_FILE,
  LONGEST_NAME,
  LONGEST_PATH,
  MAX_WORKERS as MOST_STORE_OWNERS,
  MapPage,
  MountState,
  NAME_LENGTH,
  OVERFLOW_WORDS,
  OverflowField,
  PageField,
  PageState,
  type Sizes as StoreSizes,
  UNDO_PAIRS,
  fileAt,
  isStaying,
  layoutOf,
  stayBit,
  stayWord,
} from "../../../../lab/files/src/shared/layout.ts"
export { volumeIn, volumesOf } from "../../../../lab/files/src/shared/mounts.ts"
export { slotOf } from "../../../../lab/files/src/shared/page-cache.ts"
export { MORE } from "../../../../lab/files/src/shared/shared-store.ts"
export { LockKind, type Stat as StoreStat } from "../../../../lab/files/src/store.ts"
export { STARTED_FIELDS } from "../../../../lab/late/commands.ts"
