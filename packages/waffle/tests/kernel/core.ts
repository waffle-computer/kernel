/** The kernel's core for tests: all that `kernel/core.ts` has, and what only tests need. */
export { failForGood, loseDisk } from "../../store/disk/disk-gone.ts"
export * from "../../kernel/core.ts"
export { RustCore } from "../../kernel/core/core.ts"
export { PageInRust } from "../../kernel/core/page-in-rust.ts"
export { makeFast } from "../../kernel/core-ts/combined/core/fast.ts"
export { ringAlarm } from "../../kernel/core-ts/combined/kernel/alarms.ts"
export { freePage, freeSlot } from "../../kernel/core-ts/files/src/shared/changes.ts"
export { leftInMemory } from "../../kernel/core-ts/files/src/shared/disk-state.ts"
export { LOCK_MISUSED, LockMisused } from "../../kernel/tables/shared-lock.ts"
export { MORE, SIZE_MOST, stepPages } from "../../kernel/core-ts/files/src/shared/shared-store.ts"
export { after as afterSteps, Mishap } from "../../../../lab/combined/core/mishap.ts"
export { Questions } from "../../kernel/core-ts/late/questions.ts"
/** How `eventfd`, `timerfd_create`, `signalfd` and the like make a descriptor. */
export { takeSignal } from "../../kernel/core-ts/terminals/kernel/events.ts"
export { Fifos } from "../../kernel/core-ts/terminals/kernel/fifos.ts"
export { Epolls } from "../../kernel/core-ts/terminals/kernel/epoll.ts"
export { Locks } from "../../kernel/core-ts/terminals/kernel/locks.ts"
export * as KernelRows from "../../kernel/tables/layout.ts"
export * as ModuleRows from "../../kernel/tables/rows.ts"
export { newRead, Terminals } from "../../kernel/core-ts/terminals/kernel/tty.ts"
export {
  BLOCK_BASE,
  HandleField,
  MAX_FILES,
  SOCKET_BASE,
  TERMINAL_BASE,
} from "./core/row-layout.ts"

/** What `flock` can ask for. */
export enum Flock {
  SHARED = 1,
  EXCLUSIVE = 2,
  NONBLOCK = 4,
  UNLOCK = 8,
}
