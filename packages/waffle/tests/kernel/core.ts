/** The kernel's core for tests: all that `kernel/core.ts` has, and what only tests need. */
export * from "../../kernel/core.ts"
export { RustCore } from "../../kernel/core/core.ts"
export { PageInRust } from "../../kernel/core/page-in-rust.ts"
export { makeFast } from "../../kernel/core-ts/combined/core/fast.ts"
export { ringAlarm } from "../../kernel/core-ts/combined/kernel/alarms.ts"
export { LIBC_CANCEL, LibcOpen } from "../../kernel/core-ts/combined/calls.ts"
export {
  CONTINUED,
  SENT,
  STOPPED,
  stoppedBy,
} from "../../kernel/core-ts/combined/kernel/child-status.ts"
export {
  type ChildStart,
  type JobRequest,
  MODULE_TAG,
  WaitEvent,
} from "../../kernel/core-ts/combined/kernel/kernel.ts"
export {
  DupFlag,
  type FiveCalls,
  FOLLOW,
  STAT_BYTES,
} from "../../kernel/core-ts/combined/core/five.ts"
export {
  asleepAt,
  BLOCK_BASE,
  BLOCK_BYTES,
  COMMAND_BASE,
  COMMAND_WORDS,
  FD_FILE,
  FILE_BASE,
  Futex,
  KEPT_BLOCKS,
  M,
  MAX_FDS,
  MAX_FILES,
  MAX_MEMORIES,
  MAX_THREADS,
  MEMORY_BASE,
  MODULE_BASE,
  MOST_PROCS,
  QUEUE_BASE,
  ROOT_UID,
  SMALL_PIPE_BYTES,
  TERMINAL_BASE,
  W,
  WORD_BYTES,
  WORKER_BASE,
  WorkerState,
} from "../../kernel/core-ts/combined/kernel/layout.ts"
export { beganIn, begin, FIRST_PROCESS_LOAD } from "../../kernel/core-ts/combined/kernel/memory.ts"
export { hasOwnRoom, volumeIn } from "../../kernel/core-ts/files/src/shared/mounts.ts"
export {
  AskField,
  BUCKET_NAMES,
  UNDO_PAIRS,
  LONGEST_PATH as STORE_PATH_LIMIT,
  COLD_MAP,
  DIRECT_PAGES,
  COMPUTED,
  DentryField,
  DentryFlag,
  END,
  HAS_SOURCE,
  HandleField,
  INLINE_NAME_WORDS,
  IS_RETIRED,
  isStaying,
  LONGEST_NAME,
  OVERFLOW_WORDS,
  InodeField,
  LAST_COOKIE,
  LAST_FILE,
  LOCK_NUMBER,
  MapPage,
  LOCK_OWNER,
  LOCK_WAITERS,
  MAX_WORKERS as MOST_STORE_OWNERS,
  ModeFlag,
  NAME_LENGTH,
  ONE_TURN,
  ON_DISK,
  OverflowField,
  PAGE_WAITS,
  PAGE_WORDS,
  PERMISSIONS,
  PLACES_LOST_LEAST,
  PageField,
  PageState,
  STEP_LOOKS,
  STEP_PAGES,
  type Sizes as StoreSizes,
  fileAt,
  layoutOf,
  ownerWord,
  stayBit,
  stayWord,
  NAME_REMOVED,
} from "../../kernel/core-ts/files/src/shared/layout.ts"
export { freePage, freeSlot } from "../../kernel/core-ts/files/src/shared/changes.ts"
export { bucketOf, hashOf } from "../../kernel/core-ts/files/src/shared/name-hash.ts"
export { leftInMemory } from "../../kernel/core-ts/files/src/shared/disk-state.ts"
export { LOCK_MISUSED, LockMisused, LockTaken } from "../../kernel/core-ts/files/src/shared/lock.ts"
export { MORE, SIZE_MOST, stepPages } from "../../kernel/core-ts/files/src/shared/shared-store.ts"
export { after as afterSteps, Mishap } from "../../../../lab/combined/core/mishap.ts"
export { Disposition } from "../../kernel/core-ts/combined/kernel/kernel.ts"
export { Waiter } from "../../kernel/core-ts/late/askings.ts"
export { Questions } from "../../kernel/core-ts/late/questions.ts"
export { STARTED_FIELDS } from "../../kernel/core-ts/late/commands.ts"
export {
  EVENT_BYTES,
  EVENT_BYTES as EPOLL_EVENT_BYTES,
  TimerFlag,
} from "../../kernel/core-ts/terminals/event-calls.ts"
/** How `eventfd`, `timerfd_create`, `signalfd` and the like make a descriptor. */
export { Flag } from "../../kernel/core-ts/terminals/event-calls.ts"
export { takeSignal, TimerClock } from "../../kernel/core-ts/terminals/kernel/events.ts"
export { Fifos } from "../../kernel/core-ts/terminals/kernel/fifos.ts"
export { Kind } from "../../kernel/core-ts/terminals/kernel/kinds.ts"
export { Epolls } from "../../kernel/core-ts/terminals/kernel/epoll.ts"
export { Flow, L as LineWord, RINGS } from "../../kernel/core-ts/terminals/kernel/line.ts"
export {
  LockKind,
  LockMode,
  type LockRequest,
  Locks,
  NO_END,
} from "../../kernel/core-ts/terminals/kernel/locks.ts"
export {
  type Address,
  Domain,
  NetErrno,
  SocketState,
  SocketType,
} from "../../kernel/core-ts/terminals/kernel/sockets.ts"
export {
  ALL_CHANGES,
  MAX_FILE_WATCHES,
  EVENTS_TAG,
  ROWS_TAG,
} from "../../kernel/core-ts/terminals/kernel/watches.ts"
export * as KernelRows from "../../kernel/core-ts/combined/kernel/layout.ts"
export * as ModuleRows from "../../kernel/core-ts/terminals/kernel/rows.ts"
export {
  newRead,
  PTY_MAJOR,
  Terminals,
  Y as TerminalRow,
  TtyCall,
} from "../../kernel/core-ts/terminals/kernel/tty.ts"
export {
  Cc,
  CC_BYTE,
  defaultTermios,
  FlowCall,
  Flush,
  Iflag,
  Ioctl,
  Lflag,
  Oflag,
  PtyFlag,
  TermiosWord,
} from "../../kernel/core-ts/terminals/kernel/termios.ts"
export { MAX_SOCKETS, SOCKET_BASE } from "../../kernel/core-ts/terminals/kernel/rows.ts"

/** The small kernels of the tests start synchronously. A real page keeps the start until the lock is free again. */
import { type Kernel, startLocked } from "../../kernel/core.ts"
import { StartingInRust } from "../../kernel/core/starting-in-rust.ts"

export function startFor(
  kernel: Kernel,
  slot: number,
  request: Uint8Array,
  start = startLocked,
): number {
  if (!kernel.core) return kernel.update(() => start(kernel, slot, request))
  const page = { kernel, forNotes: kernel.core }
  const starting = new StartingInRust(page, slot, request, start !== startLocked)
  const pid = starting.begin()
  if (starting.isHalfDone) starting.giveUp()
  return pid
}

/** What `flock` can ask for. */
export enum Flock {
  SHARED = 1,
  EXCLUSIVE = 2,
  NONBLOCK = 4,
  UNLOCK = 8,
}
