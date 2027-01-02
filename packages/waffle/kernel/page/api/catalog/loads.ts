/** Where the bytes of a package's program come from, and whether they are what they should be. */
import {
  readPreparedReceipt,
  type PreparedReceipt,
} from "../../../../core/wasi/prepared-receipt.ts"
import { ExecutableFormatError } from "../../../../proc/start-errno.ts"
import type { PackageProgram } from "../../types/programs.ts"
import { hexOf } from "../../../late/source.ts"
import { unlessAborted } from "../../../late/aborts.ts"
import type { Download } from "../../../late/program-response.ts"
import { download, downloadOf } from "./download.ts"
import type { Contents } from "./places.ts"
import type { Origin } from "./plan.ts"

/** The URL is opened by the consumer, so that a Worker can fetch it directly. */
export type Input = Uint8Array | Response | Download
export type Load = (signal: AbortSignal) => Promise<Input>
export async function whole(input: Input, signal: AbortSignal): Promise<Uint8Array> {
  return input instanceof Uint8Array ? input : download(input, signal)
}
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

export function loadOf({ path, wasm, source, script, maxDownloadBytes }: Origin): Load {
  if (script) return scriptOf(path, script)
  if (wasm instanceof URL) {
    const url = downloadOf(wasm, maxDownloadBytes)
    return async () => url
  }
  if (wasm === undefined && source instanceof Uint8Array) return async () => source
  if (wasm === undefined && typeof source === "function")
    return (signal) => bytesFrom(source, signal)
  throw new TypeError(`Program ${path} must give its wasm as a URL or a source loader`)
}
/** What a function of the app answers. It may never do that, so nobody waits for it once `signal` is aborted. */
async function answerOf(source: Ask, signal: AbortSignal): Promise<unknown> {
  const ask = async (): Promise<unknown> => source(signal)
  const answer = ask()
  try {
    return await unlessAborted(answer, signal)
  } catch (error) {
    void answer.then(discard, () => {})
    throw error
  }
}
/** The app may answer even after cancellation. No reader will take this body. */
export function discard(input: unknown): void {
  if (input instanceof Response && !input.body?.locked) void input.body?.cancel().catch(() => {})
}
async function bytesFrom(source: Ask, signal: AbortSignal): Promise<Input> {
  const bytes = await answerOf(source, signal)
  if (bytes instanceof Uint8Array || bytes instanceof Response) return bytes
  throw new TypeError("Program source loader must return bytes or a Response")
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
export class NotRunnable extends ExecutableFormatError {
  constructor(path: string, what: string, options?: ErrorOptions) {
    super(`Program ${path} ${what}`, options)
  }
}
/** Checks the receipt and file shape before the store takes the bytes. */
export function check(
  path: string,
  bytes: Uint8Array,
  is: Contents,
  receipt: PreparedReceipt | undefined,
): void {
  if (receipt) compare(path, is, receipt)
  if (isScript(bytes)) return
  if (!startsWith(bytes, WASM)) throw new NotRunnable(path, "is neither WebAssembly nor a script")
  if (!isWhole(bytes)) throw new NotRunnable(path, "is cut off")
}
export const isScript = (bytes: Uint8Array): boolean => startsWith(bytes, SCRIPT)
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
function compare(path: string, { source, size }: Contents, receipt: PreparedReceipt): void {
  const { output } = receipt
  if (output.bytes !== size || output.sha256 !== hexOf(source))
    throw new NotRunnable(path, "is not what its receipt says")
}
const messageOf = (error: unknown): string => (error instanceof Error ? error.message : "")
export function readReceipt(path: string, receipt: unknown): PreparedReceipt {
  try {
    return readPreparedReceipt(receipt)
  } catch (cause) {
    throw new NotRunnable(path, `has a receipt that is no good. ${messageOf(cause)}`, { cause })
  }
}
