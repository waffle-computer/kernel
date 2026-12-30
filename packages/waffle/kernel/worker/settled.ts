/**
 * Makes an instance on a shared memory, which other Workers may make larger meanwhile.
 *
 * WebKit before 327337@main, from November 19, 2026 (https://bugs.webkit.org/show_bug.cgi?id=330591), first asks how large the
 * memory is, and only then notes the instance as one that hears when it grows. The instance never learns of pages that come in
 * between, and once the engine has made its fastest code of them, its `memory.fill` and `memory.copy` can refuse those pages:
 * "Out of bounds memory access". Every growth tells all instances that are noted, so when some pages came meanwhile, one more is
 * added. Safari and Playwright's WebKit need this until they are newer than that. Then this file can go.
 *
 * The instance is not made a second time instead: the data of a program from outside would go into the memory again, where
 * other threads may have written.
 *
 * A program may have `most` pages. An instance that is begun when there are as many misses none that it can use, and of the others
 * each Worker makes one at a time. So `reservedFor` keeps one page for each Worker beyond `most`.
 */
import { MAX_WORKERS } from "../tables/layout.ts"

/**
 * Only its errors have a `line`, wherever the script comes from. The other engines have no such fault, and in Chromium each
 * question for the size interrupts all Workers that have the memory.
 */
const IN_WEBKIT = "line" in new Error()

/** The maximum of a shared memory in which a program may have `most` pages. */
export const reservedFor = (most: number): number => (IN_WEBKIT ? most + MAX_WORKERS : most)

export function onSharedMemory<T>(
  memory: WebAssembly.Memory,
  most: number,
  make: () => T,
  notify: () => void,
): T {
  if (!IN_WEBKIT) return make()
  // The length of `buffer` may be an old one in this Worker. This answer never is.
  const pages = memory.grow(0)
  const made = make()
  if (pages < most && memory.grow(0) !== pages) notify()
  return made
}
