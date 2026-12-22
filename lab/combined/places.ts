/** Where the prototype finds what it does not build itself. */
const CACHE = "/work/cache/waffle-redesign"
/**
 * Programs that were built with commit 543e86e4 of our wasi-libc. `bash`, `git`, `init`, `python` and `env` have its arguments, but
 * not its `vfork`.
 */
const BUILT = `${CACHE}/libc-543e86e4b4c8a5a2be25f1c524b51611776c6343`

/** The test programs of `guest-names.ts` and `threads/guests`, whose `build.sh` makes them. */
export const GUESTS = process.env.LAB_GUESTS ?? `${CACHE}/threads-guests`
export const PROGRAMS = process.env.LAB_PROGRAMS ?? `${BUILT}/programs-all`
/** The modules of Python, from the release. */
export const PYTHON_MODULES = process.env.LAB_PYTHON_MODULES ?? `${CACHE}/python-stdlib.tgz`
export const WAFFLIFY = process.env.LAB_WAFFLIFY ?? `${import.meta.dir}/../../packages/waffle/interrupt/wafflify.wasm`
/** `web/src` of bun-wasm at commit d5679070f. */
export const BUN_SOURCE = process.env.LAB_BUN_SOURCE ?? "/work/projects/bun-wasm/web/src"
/** For what a run makes and deletes. */
export const SCRATCH = process.env.LAB_SCRATCH ?? "/work/tmp"
