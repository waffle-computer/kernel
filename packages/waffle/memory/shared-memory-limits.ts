// How much shared memory a guest gets. No imports: runtime admission and the program build
// tools (`tools/shared-memory-limits.ts` links here) apply the same rule.

/** Maximum an unchanged threaded SDK build links, and the one a threaded image whose declared
 * maximum looks like a toolchain default receives (32 MiB). */
export const THREAD_DEFAULT_MEMORY_PAGES = 512
/** Maximum an unchanged non-threaded SDK build links, and the largest declared maximum a shared
 * memory keeps as declared from its maximum alone (256 MiB). Toolchains declare more by default
 * (wasm-ld 4 GiB for a shared PIC image, Rust 1 GiB for wasip1-threads), and Safari reserves a
 * shared memory's whole maximum up front, so a larger maximum alone is no evidence of need. */
export const PROGRAM_MAX_MEMORY_PAGES = 4096
/** Ceiling of every admitted shared guest memory (3.75 GiB). The top 256 MiB of the wasm32
 * address space is never a live guest address, so a guest may use it for tags, and a memory's
 * byte length stays below 2^32. */
export const SHARED_MEMORY_MAX_PAGES = 61_440

/**
 * The maximum pages an image importing one shared memory runs with, or `undefined` when no
 * admissible maximum holds its initial pages. A declared maximum up to 256 MiB is kept. Above
 * that, the image receives its kind's default (32 MiB threaded, 256 MiB otherwise) when its
 * initial memory fits it; an image whose initial memory alone exceeds that default keeps its
 * declared maximum up to the ceiling. The page's reservation ledger bounds every result.
 */
export function admittedMaximumPages(
  initialPages: number,
  declaredMaximumPages: number,
  threaded: boolean,
): number | undefined {
  const maximum = admittedCeiling(initialPages, declaredMaximumPages, threaded)
  return initialPages <= maximum ? maximum : undefined
}

function admittedCeiling(initial: number, declared: number, threaded: boolean): number {
  if (declared <= PROGRAM_MAX_MEMORY_PAGES) return declared
  const fallback = threaded ? THREAD_DEFAULT_MEMORY_PAGES : PROGRAM_MAX_MEMORY_PAGES
  if (initial <= fallback) return fallback
  return Math.min(declared, SHARED_MEMORY_MAX_PAGES)
}
