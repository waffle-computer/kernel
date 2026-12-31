/** The kernel's core for tests: all that `kernel/core.ts` has, and what only tests need. */
import { DIRECT_PAGES, PAGE, PAGE_WORDS } from "../../kernel/tables/store.ts"

export { failForGood, loseDisk } from "../../store/disk/answers.ts"
export * from "../../kernel/core.ts"
export { RustCore } from "../../kernel/core/core.ts"
export { PageInRust } from "../../kernel/core/page-in-rust.ts"
export { LOCK_MISUSED, LockMisused } from "../../kernel/tables/shared-lock.ts"
export { after as afterSteps, Mishap } from "../../../../lab/combined/core/mishap.ts"
export * as KernelRows from "../../kernel/tables/layout.ts"
export * as ModuleRows from "../../kernel/tables/rows.ts"
export {
  BLOCK_BASE,
  HandleField,
  MAX_FILES,
  SOCKET_BASE,
  TERMINAL_BASE,
} from "./core/row-layout.ts"

/** The largest file that the pages of numbers can lead to. */
export const SIZE_MOST = (DIRECT_PAGES + PAGE_WORDS + PAGE_WORDS * PAGE_WORDS) * PAGE
/** What `flock` can ask for. */
export enum Flock {
  SHARED = 1,
  EXCLUSIVE = 2,
  NONBLOCK = 4,
  UNLOCK = 8,
}
