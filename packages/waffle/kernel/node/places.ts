/** Where the package's own files are on this computer. In a page they come from the app's server. */
import fs from "node:fs/promises"
import { RuntimeFileError, RuntimeFileFailure } from "../../core/control/runtime-file-error.ts"

/** The kernel, and its part for programs behind lanes. */
export const CORE = new URL("../core/kernel.wasm", import.meta.url).href
export const LANE_CORE = new URL("../core/kernel-lanes.wasm", import.meta.url).href
export const readBytes = (href: string): Promise<Uint8Array<ArrayBuffer>> =>
  fs.readFile(new URL(href))
/** The error names the file, because an incomplete package is the likeliest reason. */
export async function readKernel(href: string): Promise<Uint8Array<ArrayBuffer>> {
  try {
    return await readBytes(href)
  } catch (cause) {
    throw new RuntimeFileError(new URL(href), RuntimeFileFailure.UNREACHABLE, { cause })
  }
}

/** Each is started as a Worker. */
export const PROGRAM = new URL("./program.ts", import.meta.url)
/** Keeps the files in its memory when there are more than the threads share. */
export const DISK = new URL("../page/disk-worker.ts", import.meta.url)
/** A Worker starts this one itself. */
export const ADMISSION = new URL("../worker/admission/worker.ts", import.meta.url).href
export const FORK_TOOL = new URL("../../interrupt/wafflify.wasm", import.meta.url).href
