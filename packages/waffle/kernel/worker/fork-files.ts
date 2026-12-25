/**
 * A Worker's end of what a program needs when it forks: its copies of functions, or its own bytes and the tool that makes such
 * copies from them. The page loads them, once for all Workers, and only it knows where they are: see `page/fork-files.ts`.
 */
import { synthesizerOf } from "../../interrupt/wafflify.ts"
import { untilAborted } from "../../core/control/until-aborted.ts"
import type { PreparedIdentity } from "../../core/wasi/prepared-receipt.ts"
import type { Synthesize } from "./compile.ts"
import { NoForkFile } from "./fork-errno.ts"

/** One of the files of copies that the build has made for a program. */
export interface CopiesFile {
  /** The number that the program has in the system image or among those that the page vouches for. */
  readonly program: number
  readonly file: number
  /** What it has to contain, as the program says. */
  readonly content: PreparedIdentity
}
/** To the page. Each Worker counts its requests. */
export interface ForkFileRequest {
  readonly forkFile: number
  /** Without this and `bytesOf`, the tool is wanted. */
  readonly copies?: CopiesFile | undefined
  /** The number of a program whose own bytes are wanted. */
  readonly bytesOf?: number | undefined
  /** Nobody waits for this one any more. */
  readonly isOver?: true
}
export type ForkFileAnswer =
  | { readonly module: WebAssembly.Module; readonly url: string; readonly status?: number }
  | { readonly bytes: Uint8Array }
  | { readonly errno: number }
/** From the page. It comes as an ordinary message, because Firefox sends no module through a `MessagePort`. */
export interface ForkFileReply {
  readonly forkFile: number
  readonly answer: ForkFileAnswer
}
type Arrived = Exclude<ForkFileAnswer, { errno: number }>
type ArrivedModule = Extract<ForkFileAnswer, { module: WebAssembly.Module }>
type ArrivedBytes = Extract<ForkFileAnswer, { bytes: Uint8Array }>
type Wanted = Pick<ForkFileRequest, "copies" | "bytesOf">

const requests = new Map<number, PromiseWithResolvers<Arrived>>()
let last = 0
const tell = (message: ForkFileRequest): void => postMessage(message)

/** For the Worker's `onmessage`. */
export function takeForkFile({ forkFile: number, answer }: ForkFileReply): void {
  const request = requests.get(number)
  requests.delete(number)
  if ("errno" in answer) request?.reject(new NoForkFile(answer.errno))
  else request?.resolve(answer)
}
/** `signal` comes when the program doesn't wait any more. */
async function ask<What extends Arrived>(wanted: Wanted, signal: AbortSignal): Promise<What> {
  signal.throwIfAborted()
  const number = ++last
  const request = Promise.withResolvers<Arrived>()
  requests.set(number, request)
  tell({ forkFile: number, ...wanted })
  try {
    // The page answers what it was asked for.
    return (await untilAborted(request.promise, signal)) as What
  } finally {
    if (requests.delete(number)) tell({ forkFile: number, isOver: true })
  }
}

export const forkCopies = async (
  copies: CopiesFile,
  signal: AbortSignal,
): Promise<WebAssembly.Module> => (await ask<ArrivedModule>({ copies }, signal)).module
/** Of a program that the system image doesn't have. */
export const programBytes = async (program: number, signal: AbortSignal): Promise<Uint8Array> =>
  (await ask<ArrivedBytes>({ bytesOf: program }, signal)).bytes

let tool: Synthesize | undefined
export async function forkTool(signal: AbortSignal): Promise<Synthesize> {
  if (tool) return tool
  const { module, url, status } = await ask<ArrivedModule>({}, signal)
  const synthesize = synthesizerOf({ module, url: new URL(url), status })
  tool ??= (source) => synthesize(source).bytes
  return tool
}
