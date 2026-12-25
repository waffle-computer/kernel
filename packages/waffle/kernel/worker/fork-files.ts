/**
 * A Worker's end of the files that a program needs when it forks: its copies of functions, and the tool that makes such
 * copies. The page loads them, once for all Workers, and only it knows where they are: see `page/fork-files.ts`.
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
  /** Without it, the tool is wanted. */
  readonly copies?: CopiesFile
  /** Nobody waits for this one any more. */
  readonly isOver?: true
}
export type ForkFileAnswer =
  | { readonly module: WebAssembly.Module; readonly url: string; readonly status?: number }
  | { readonly errno: number }
/** From the page. It comes as an ordinary message, because Firefox sends no module through a `MessagePort`. */
export interface ForkFileReply {
  readonly forkFile: number
  readonly answer: ForkFileAnswer
}
type Arrived = Extract<ForkFileAnswer, { module: WebAssembly.Module }>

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
async function ask(copies: CopiesFile | undefined, signal: AbortSignal): Promise<Arrived> {
  signal.throwIfAborted()
  const number = ++last
  const request = Promise.withResolvers<Arrived>()
  requests.set(number, request)
  tell({ forkFile: number, copies })
  try {
    return await untilAborted(request.promise, signal)
  } finally {
    if (requests.delete(number)) tell({ forkFile: number, isOver: true })
  }
}

export const forkCopies = async (
  copies: CopiesFile,
  signal: AbortSignal,
): Promise<WebAssembly.Module> => (await ask(copies, signal)).module

let tool: Synthesize | undefined
export async function forkTool(signal: AbortSignal): Promise<Synthesize> {
  if (tool) return tool
  const { module, url, status } = await ask(undefined, signal)
  const synthesize = synthesizerOf({ module, url: new URL(url), status })
  tool ??= (source) => synthesize(source).bytes
  return tool
}
