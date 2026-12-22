/** Where the runner finds the toolchain, and where it keeps the test programs. */
const CACHE = "/work/cache/waffle-redesign"
export const SDK = process.env.LAB_SDK ?? "/work/cache/wasi-sdk-35.0-x86_64-linux"
/** The library of the programs in `lab/combined/places.ts`. */
export const SYSROOT = process.env.LAB_SYSROOT ?? `${CACHE}/libc-543e86e4b4c8a5a2be25f1c524b51611776c6343/sysroot/wasm32-wasip1`
export const THREADS_SYSROOT = process.env.LAB_THREADS_SYSROOT ?? `${CACHE}/threads/sysroot/sysroot`
export const PREPARE = process.env.LAB_PREPARE ?? `${import.meta.dir}/../../packages/waffle/interrupt/wafflify-prepare.wasm`
export const BUILT = process.env.LAB_FIXTURES ?? `${CACHE}/move/fixtures`
/** The sources of `libc-test` at the commit that `test/CMakeLists.txt` of wasi-libc names: its tests print and count errors with them. */
export const LIBC_TEST = process.env.LAB_LIBC_TEST ?? `${CACHE}/move/libc-test`
