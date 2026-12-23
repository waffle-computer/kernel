/** The kernel's core for tests: all that `kernel/core.ts` has, and what only tests need. */
export * from "../../kernel/core.ts"
export { type FiveCalls } from "../../../../lab/combined/core/five.ts"
export {
  COMMAND_BASE,
  COMMAND_WORDS,
  FILE_BASE,
  MAX_FILES,
  MODULE_BASE,
  MOST_PROCS,
  ROOT_UID,
  TERMINAL_BASE,
  WORD_BYTES,
  WORKER_BASE,
} from "../../../../lab/combined/kernel/layout.ts"
export { FIRST_PROCESS_LOAD } from "../../../../lab/combined/kernel/memory.ts"
export { check, checkDisk } from "../../../../lab/files/src/shared/check.ts"
export {
  DIRECT_PAGES,
  DentryField,
  END,
  HAS_SOURCE,
  HandleField,
  IS_RETIRED,
  InodeField,
  LAST_COOKIE,
  LAST_FILE,
  LOCK_WAITERS,
  MAX_WORKERS as MOST_STORE_OWNERS,
  ModeFlag,
  PageField,
  STEP_PAGES,
  type Sizes as StoreSizes,
  fileAt,
  layoutOf,
  stayBit,
  stayWord,
} from "../../../../lab/files/src/shared/layout.ts"
export { MORE, stepPages } from "../../../../lab/files/src/shared/shared-store.ts"
export { brokenRules, brokenRulesLocked } from "../../../../lab/isolation/rules.ts"
export { Waiter } from "../../../../lab/late/askings.ts"
export { STARTED_FIELDS } from "../../../../lab/late/commands.ts"
export { type Address } from "../../../../lab/terminals/kernel/sockets.ts"
