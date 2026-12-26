/** Where the package's own files are on this computer. In a page they come from the app's server. */

/** Each is started as a Worker. */
export const PROGRAM = new URL("../worker/worker.ts", import.meta.url)
/** Keeps the files in its memory when there are more than the threads share. */
export const DISK = new URL("../page/disk-worker.ts", import.meta.url)
/** A Worker starts this one itself. */
export const ADMISSION = new URL("../worker/admission/worker.ts", import.meta.url).href
export const FORK_TOOL = new URL("../../interrupt/wafflify.wasm", import.meta.url).href
