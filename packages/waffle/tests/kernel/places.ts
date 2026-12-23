/**
 * Where the tests find programs that this repository doesn't have. A test that needs some is left out until a variable names
 * them. The suites of `run.ts` don't need that: they build or download theirs.
 */
import { tmpdir } from "node:os"

/** A folder of prepared programs that were built with the C library of this kernel, and their `manifest.json`. */
export const PROGRAMS = process.env.LAB_PROGRAMS ?? ""
/** A folder with the C programs of `guests`, built and prepared: those of `guest-names.ts` and `ADDED_GUESTS`. */
export const GUESTS = process.env.LAB_GUESTS ?? ""
/** Names of more test programs there, separated by commas. */
export const ADDED_GUESTS = (process.env.LAB_ADDED_GUESTS ?? "").split(",").filter(Boolean)
/**
 * The programs of the pinned release, as they are, for tests of what unmodified programs need. `run.ts` downloads them into
 * `.build/test-programs` at the root of the repository.
 */
export const RELEASE = process.env.WAFFLE_TEST_PROGRAMS ?? ""
/** `guests/move/long-wait.c`, built and prepared, in a folder. */
export const FIXTURES = process.env.LAB_FIXTURES ?? ""
/** The Rust core, as `build-kernel.ts --tests` made it. */
export const CORE_MODULES = process.env.LAB_CORE_MODULES ?? ""
export const WAFFLIFY =
  process.env.LAB_WAFFLIFY ?? `${import.meta.dir}/../../interrupt/wafflify.wasm`
/** The tool in `lab/programs/fork-modules`, built with `cargo build --release`. */
export const FORK_TOOL = process.env.LAB_FORK_TOOL ?? ""
/** For what a run makes and deletes. */
export const SCRATCH = process.env.LAB_SCRATCH ?? tmpdir()
