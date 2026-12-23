/** Where the bytes of a package's program come from, and whether they are what they should be. */
import {
  readPreparedReceipt,
  type PreparedReceipt,
} from "../../../../core/wasi/prepared-receipt.ts"
import type { PackageProgram } from "../../../../programs/index.ts"
import { hexOf } from "../../../late/source.ts"
import { downloadOf } from "./download.ts"
import type { Contents } from "./places.ts"

/** It settles only when nothing of it goes on any more. */
export type Load = (signal: AbortSignal) => Promise<Uint8Array>
type Script = NonNullable<PackageProgram["script"]>
const encoder = new TextEncoder()
const WASM = [0, 0x61, 0x73, 0x6d]
const SCRIPT = [0x23, 0x21]

export function loadOf({ path, wasm, source, script, maxDownloadBytes }: PackageProgram): Load {
  if (script) return scriptOf(path, script)
  if (wasm instanceof URL) return downloadOf(wasm, maxDownloadBytes)
  if (wasm === undefined && typeof source === "function") return async () => bytesFrom(source)
  throw new TypeError(`Program ${path} must give its wasm as a URL or a source loader`)
}
export async function bytesFrom(
  source: () => Uint8Array | Promise<Uint8Array>,
): Promise<Uint8Array> {
  const bytes: unknown = await source()
  if (bytes instanceof Uint8Array) return bytes
  throw new TypeError("Program source loader must return bytes")
}
/** The first line names the interpreter. The text may have one of its own, which is a comment then. */
function scriptOf(path: string, { interpreter, source }: Script): Load {
  if (!interpreter.startsWith("/"))
    throw new TypeError(`The interpreter of ${path} must be an absolute path`)
  return async () => {
    const text: unknown = await source()
    if (typeof text !== "string") throw new TypeError("Script source loader must return text")
    return encoder.encode(`#!${interpreter}\n${text}`)
  }
}

/** The kernel would refuse it too, but by then the bytes would be in the file for good. */
export class NotRunnable extends Error {
  constructor(path: string, what: string, options?: ErrorOptions) {
    super(`Program ${path} ${what}`, options)
  }
}
export function check(path: string, bytes: Uint8Array, is: Contents, receipt: unknown): void {
  if (receipt !== undefined) compare(path, is, receipt)
  const isKnown = [WASM, SCRIPT].some((magic) => magic.every((byte, at) => bytes[at] === byte))
  if (!isKnown) throw new NotRunnable(path, "is neither WebAssembly nor a script")
}
function compare(path: string, { source, size }: Contents, receipt: unknown): void {
  const { output } = readReceipt(path, receipt)
  if (output.bytes !== size || output.sha256 !== hexOf(source))
    throw new NotRunnable(path, "is not what its receipt says")
}
function readReceipt(path: string, receipt: unknown): PreparedReceipt {
  try {
    return readPreparedReceipt(receipt)
  } catch (cause) {
    throw new NotRunnable(path, "has a receipt that is no good", { cause })
  }
}
