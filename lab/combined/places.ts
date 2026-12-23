/** Where the prototype finds what it does not build itself. */
const CACHE = "/work/cache/waffle-redesign"
/**
 * Programs that were built with commit 543e86e4 of our wasi-libc. `bash`, `git`, `init`, `python` and `env` have its arguments, but
 * not its `vfork`.
 */
const BUILT = `${CACHE}/libc-543e86e4b4c8a5a2be25f1c524b51611776c6343`

/** The test programs of `guest-names.ts`, `threads/guests` and `terminals/guests`, whose `build.sh` makes them. */
export const GUESTS = process.env.LAB_GUESTS ?? `${CACHE}/joined-guests`
/** Names of more test programs there, separated by commas. */
export const ADDED_GUESTS = (process.env.LAB_ADDED_GUESTS ?? "").split(",").filter(Boolean)
export const PROGRAMS = process.env.LAB_PROGRAMS ?? `${BUILT}/programs-all`
/** The Rust core, as `core-rust/build.ts` made it. After a change to it or to the tables, `lab/core-rust/out` has the new one. */
export const CORE_MODULES = process.env.LAB_CORE_MODULES ?? `${CACHE}/core-rust-e134491ddc`
/** The modules of Python, from the release. */
export const PYTHON_MODULES = process.env.LAB_PYTHON_MODULES ?? `${CACHE}/python-stdlib.tgz`
export const WAFFLIFY = process.env.LAB_WAFFLIFY ?? `${import.meta.dir}/../../packages/waffle/interrupt/wafflify.wasm`
/** The tool in `lab/programs/fork-modules`, built with `cargo build --release`. */
export const FORK_TOOL = process.env.LAB_FORK_TOOL ?? `${CACHE}/fork-modules/fork-modules`
/** `web/src` of bun-wasm at commit d5679070f. */
export const BUN_SOURCE = process.env.LAB_BUN_SOURCE ?? "/work/projects/bun-wasm/web/src"
/** For what a run makes and deletes. */
export const SCRATCH = process.env.LAB_SCRATCH ?? "/work/tmp"
