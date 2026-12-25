/** Where the package's own files are on this computer. In a page they come from the app's server, under the same names. */

/** Each is started as a Worker. */
export const PROGRAM = new URL("../worker/worker.ts", import.meta.url)
/** Keeps the files in its memory when there are more than the threads share. */
export const DISK = new URL("../page/disk-worker.ts", import.meta.url)
const ADMISSION = new URL("../worker/admission-worker.ts", import.meta.url)
export const FORK_TOOL = new URL("../../interrupt/wafflify.wasm", import.meta.url)

/** What the kernel's Workers start themselves. They name it as a page's server does. */
const SERVED: ReadonlyMap<string, URL> = new Map([["/admission-worker.js", ADMISSION]])
export function placeOf(script: string | URL): URL {
  const place = SERVED.get(String(script))
  if (place) return place
  throw new TypeError(`there is no ${String(script)} for a Worker on this computer`)
}
