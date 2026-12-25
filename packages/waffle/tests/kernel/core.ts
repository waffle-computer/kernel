/** The kernel's core for tests: all that `kernel/core.ts` has, and what only tests need. */
export * from "../../kernel/core.ts"
export { makeFast } from "../../kernel/core-ts/combined/core/fast.ts"
export { ringAlarm } from "../../kernel/core-ts/combined/kernel/alarms.ts"
export { CONTINUED, stoppedBy } from "../../kernel/core-ts/combined/kernel/child-status.ts"
export { WaitEvent } from "../../kernel/core-ts/combined/kernel/kernel.ts"
export {
  DupFlag,
  type FiveCalls,
  FOLLOW,
  STAT_BYTES,
} from "../../kernel/core-ts/combined/core/five.ts"
export {
  BLOCK_BYTES,
  COMMAND_BASE,
  COMMAND_WORDS,
  FILE_BASE,
  KEPT_BLOCKS,
  MAX_FILES,
  MODULE_BASE,
  MOST_PROCS,
  QUEUE_BASE,
  ROOT_UID,
  SMALL_PIPE_BYTES,
  TERMINAL_BASE,
  W,
  WORD_BYTES,
  WORKER_BASE,
} from "../../kernel/core-ts/combined/kernel/layout.ts"
export { beganIn, begin, FIRST_PROCESS_LOAD } from "../../kernel/core-ts/combined/kernel/memory.ts"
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
  LOCK_NUMBER,
  LOCK_OWNER,
  LOCK_WAITERS,
  MAX_WORKERS as MOST_STORE_OWNERS,
  ModeFlag,
  ONE_TURN,
  PAGE_WAITS,
  PageField,
  STEP_PAGES,
  type Sizes as StoreSizes,
  fileAt,
  layoutOf,
  ownerWord,
  stayBit,
  stayWord,
} from "../../kernel/core-ts/files/src/shared/layout.ts"
export { LOCK_MISUSED, LockMisused, LockTaken } from "../../kernel/core-ts/files/src/shared/lock.ts"
export { MORE, stepPages } from "../../kernel/core-ts/files/src/shared/shared-store.ts"
export { after as afterSteps, Mishap } from "../../../../lab/combined/core/mishap.ts"
export { brokenRules, brokenRulesLocked } from "../../../../lab/isolation/rules.ts"
export { Disposition } from "../../kernel/core-ts/combined/kernel/kernel.ts"
export { Waiter } from "../../kernel/core-ts/late/askings.ts"
export { STARTED_FIELDS } from "../../kernel/core-ts/late/commands.ts"
export { takeSignal, TimerClock } from "../../kernel/core-ts/terminals/kernel/events.ts"
export { Kind } from "../../kernel/core-ts/terminals/kernel/kinds.ts"
export { Epolls } from "../../kernel/core-ts/terminals/kernel/epoll.ts"
export {
  LockKind,
  LockMode,
  type LockRequest,
  Locks,
  NO_END,
} from "../../kernel/core-ts/terminals/kernel/locks.ts"
export { type Address } from "../../kernel/core-ts/terminals/kernel/sockets.ts"
export * as KernelRows from "../../kernel/core-ts/combined/kernel/layout.ts"
export * as ModuleRows from "../../kernel/core-ts/terminals/kernel/rows.ts"
export { L as LineRow, RINGS } from "../../kernel/core-ts/terminals/kernel/line.ts"
export { newRead, Terminals, Y as TerminalRow } from "../../kernel/core-ts/terminals/kernel/tty.ts"
export {
  Cc,
  CC_BYTE,
  defaultTermios,
  Flush,
  Iflag,
  Ioctl,
} from "../../kernel/core-ts/terminals/kernel/termios.ts"
