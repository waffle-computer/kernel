/** Where the prototype finds what it does not build itself. */
const CACHE = "/work/cache/waffle-redesign"

/** The test programs of `guest-names.ts`. `guests/build.sh` makes them. */
export const GUESTS = process.env.LAB_GUESTS ?? `${CACHE}/core-rust/guests`
export const PROGRAMS = process.env.LAB_PROGRAMS ?? "/work/reports/waffle-speed/harness-scoreboard/.cache/programs/programs-v0.0.43"
export const WAFFLIFY = process.env.LAB_WAFFLIFY ?? `${import.meta.dir}/../../packages/waffle/interrupt/wafflify.wasm`
/** For what a run makes and deletes. */
export const SCRATCH = process.env.LAB_SCRATCH ?? "/work/tmp"
