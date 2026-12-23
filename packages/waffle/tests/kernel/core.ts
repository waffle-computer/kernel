/** The kernel's core for tests: all that `kernel/core.ts` has, and what only tests need. */
export * from "../../kernel/core.ts"
export { DupFlag, type FiveCalls, FOLLOW, STAT_BYTES } from "../../../../lab/combined/core/five.ts"
export {
  COMMAND_BASE,
  COMMAND_WORDS,
  FILE_BASE,
  MAX_FILES,
  MODULE_BASE,
  MOST_PROCS,
  QUEUE_BASE,
  ROOT_UID,
  TERMINAL_BASE,
  W,
  WORD_BYTES,
  WORKER_BASE,
} from "../../../../lab/combined/kernel/layout.ts"
export { tallyOf } from "../../../../lab/core-rust/checked.ts"
export { coreFile } from "../../../../lab/core-rust/files.ts"
export { check, checkDisk } from "../../../../lab/files/src/shared/check.ts"
export {
  DIRECT_PAGES,
  DentryField,
  END,
  HAS_SOURCE,
  HandleField,
  InodeField,
  LAST_COOKIE,
  LAST_FILE,
  MAX_WORKERS as MOST_STORE_OWNERS,
  PageField,
  type Sizes as StoreSizes,
  fileAt,
  layoutOf,
  stayBit,
  stayWord,
} from "../../../../lab/files/src/shared/layout.ts"
export { MORE } from "../../../../lab/files/src/shared/shared-store.ts"
export { brokenRules, brokenRulesLocked } from "../../../../lab/isolation/rules.ts"
export { STARTED_FIELDS } from "../../../../lab/late/commands.ts"
export { type Address } from "../../../../lab/terminals/kernel/sockets.ts"
