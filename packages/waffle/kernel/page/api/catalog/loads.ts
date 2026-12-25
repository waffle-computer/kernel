/** Where the bytes of a package's program come from, and whether they are what they should be. */
import {
  readPreparedReceipt,
  type PreparedReceipt,
} from "../../../../core/wasi/prepared-receipt.ts"
import type { PackageProgram } from "../../types/programs.ts"
import { hexOf } from "../../../late/source.ts"
import { filesBeside, isPacked, packedIn, versionProblem } from "../../../worker/packed.ts"
import { unlessAborted } from "../../own/aborts.ts"
import { downloadOf } from "./download.ts"
import type { Contents } from "./places.ts"

/** It settles soon after `signal` is aborted. A download is closed by then. A function of the app may go on, but for nobody. */
export type Load = (signal: AbortSignal) => Promise<Uint8Array>
type Ask = (signal: AbortSignal) => unknown
type Script = NonNullable<PackageProgram["script"]>
const encoder = new TextEncoder()
const WASM = [0, 0x61, 0x73, 0x6d]
const WASM_HEADER_BYTES = 8
const SCRIPT = [0x23, 0x21]
/** How WebAssembly writes a size: seven bits in each byte, and one that says whether more follow. */
const SIZE_BITS = 7
const SIZE_MORE = 1 << SIZE_BITS
const SIZE_BYTES = 5

export function loadOf({ path, wasm, source, script, maxDownloadBytes }: PackageProgram): Load {
  if (script) return scriptOf(path, script)
  if (wasm instanceof URL) return downloadOf(wasm, maxDownloadBytes)
  if (wasm === undefined && typeof source === "function")
    return (signal) => bytesFrom(source, signal)
  throw new TypeError(`Program ${path} must give its wasm as a URL or a source loader`)
}
/** What a function of the app answers. It may never do that, so nobody waits for it once `signal` is aborted. */
async function answerOf(source: Ask, signal: AbortSignal): Promise<unknown> {
  const ask = async (): Promise<unknown> => source(signal)
  return unlessAborted(ask(), signal)
}
async function bytesFrom(source: Ask, signal: AbortSignal): Promise<Uint8Array> {
  const bytes = await answerOf(source, signal)
  if (bytes instanceof Uint8Array) return bytes
  throw new TypeError("Program source loader must return bytes")
}
/** The first line names the interpreter. The text may have one of its own, which is a comment then. */
function scriptOf(path: string, { interpreter, source }: Script): Load {
  if (!interpreter.startsWith("/"))
    throw new TypeError(`The interpreter of ${path} must be an absolute path`)
  return async (signal) => {
    const text = await answerOf(source, signal)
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
/** Answers the receipt when there is one, and the bytes are what it says. */
export function check(
  path: string,
  bytes: Uint8Array,
  is: Contents,
  given: unknown,
): PreparedReceipt | undefined {
  const receipt = given === undefined ? undefined : compare(path, is, given)
  if (startsWith(bytes, SCRIPT)) return receipt
  if (!startsWith(bytes, WASM)) throw new NotRunnable(path, "is neither WebAssembly nor a script")
  if (!isWhole(bytes)) throw new NotRunnable(path, "is cut off")
  if (receipt && isPacked(bytes)) checkPacked(path, bytes, receipt)
  return receipt
}
/** What the build has written into a program counts only when its receipt has shown whose bytes these are. */
function checkPacked(path: string, bytes: Uint8Array, { copies }: PreparedReceipt): void {
  const problem = versionProblem(packedIn(bytes))
  if (problem) throw new NotRunnable(path, problem)
  const files = filesBeside(bytes)
  if (copies && copies.length !== files)
    throw new NotRunnable(
      path,
      `comes with ${files} files of copies for fork, and its receipt has ${copies.length} addresses`,
    )
}
const startsWith = (bytes: Uint8Array, magic: readonly number[]): boolean =>
  magic.every((byte, at) => bytes[at] === byte)
/** Whether the last section ends where the file does. A server that gives a part of a file need not say so. */
function isWhole(bytes: Uint8Array): boolean {
  let at = WASM_HEADER_BYTES
  while (at < bytes.length) at = endOfSection(bytes, at)
  return at === bytes.length
}
/** Behind the file when the section has no whole header. */
function endOfSection(bytes: Uint8Array, from: number): number {
  let size = 0
  for (let i = 0; i < SIZE_BYTES; i++) {
    const at = from + 1 + i
    const byte = bytes[at] ?? SIZE_MORE
    size += (byte % SIZE_MORE) * 2 ** (SIZE_BITS * i)
    if (byte < SIZE_MORE) return at + 1 + size
  }
  return Infinity
}
function compare(path: string, { source, size }: Contents, given: unknown): PreparedReceipt {
  const receipt = readReceipt(path, given)
  const { output } = receipt
  if (output.bytes !== size || output.sha256 !== hexOf(source))
    throw new NotRunnable(path, "is not what its receipt says")
  return receipt
}
const messageOf = (error: unknown): string => (error instanceof Error ? error.message : "")
function readReceipt(path: string, receipt: unknown): PreparedReceipt {
  try {
    return readPreparedReceipt(receipt)
  } catch (cause) {
    throw new NotRunnable(path, `has a receipt that is no good. ${messageOf(cause)}`, { cause })
  }
}
