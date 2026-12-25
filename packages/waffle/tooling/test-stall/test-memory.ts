import type { afterAll } from "bun:test"

const MIB = 1 << 20
/** With less than this, a collection isn't worth its time. */
const MUCH = 512 * MIB
/** CI runs four files at a time in 16 GB, and some of them start compilers and other programs beside that. */
const TOO_MUCH = 3072 * MIB
/** Without `--parallel` the files share one process, and nobody could say which one it was. */
const isAlone = process.env.BUN_TEST_WORKER_ID !== undefined

/**
 * Lets a test file start without what the ones before it left, and fails one that leaves too much itself.
 *
 * With `--parallel`, as in CI, one process runs many files one after the other. What a file leaves is garbage once it is over, but
 * nothing collects it then. And the more memory a process has, the longer its engine waits until it collects. So a file that left
 * 5 GB and one after it that makes much garbage filled the 16 GB of CI's machine, which ended the job without a reason.
 */
export function limitMemory(atEnd: typeof afterAll): void {
  if (process.memoryUsage.rss() > MUCH) Bun.gc(true)
  if (isAlone) atEnd(checkMemory)
}

function checkMemory(): void {
  if (process.memoryUsage.rss() <= TOO_MUCH) return
  // Much of it can be garbage that the engine hasn't collected yet. The next file begins without that, so it does no harm.
  Bun.gc(true)
  const used = process.memoryUsage.rss()
  if (used <= TOO_MUCH) return
  throw new Error(
    `${Bun.main} ends with ${Math.round(used / MIB)} MB in its process, and ${TOO_MUCH / MIB} are the most. Something may keep memory that no test needs any more, such as a kernel for each of its tests.`,
  )
}
