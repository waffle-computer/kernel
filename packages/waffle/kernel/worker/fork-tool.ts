/**
 * A Worker's end of the tool that makes what forked processes go on in. It is large, and few programs need it, so the
 * page loads it when one forks, once for all Workers: see `page/fork-tool.ts`.
 */
import { synthesizerOf } from "../../interrupt/wafflify.ts"
import { untilAborted } from "../../core/control/until-aborted.ts"
import type { Synthesize } from "./compile.ts"
import { NoForkTool } from "./fork-errno.ts"

/** To the page. Each Worker counts its requests, and has one at a time. */
export interface ToolRequest {
  readonly forkTool: number
  /** Nobody waits for this one any more. */
  readonly isOver?: true
}
export type ToolAnswer =
  | { readonly module: WebAssembly.Module; readonly url: string; readonly status?: number }
  | { readonly errno: number }
/** From the page. It comes as an ordinary message, because Firefox sends no module through a `MessagePort`. */
export interface ToolReply {
  readonly forkTool: number
  readonly answer: ToolAnswer
}

/** One request, for all programs here that wait for the tool. */
interface Request extends PromiseWithResolvers<Synthesize> {
  readonly number: number
  waiting: number
}
let tool: Synthesize | undefined
let request: Request | undefined
let requests = 0

const tell = (message: ToolRequest): void => postMessage(message)
function ask(): Request {
  const number = ++requests
  tell({ forkTool: number })
  return { ...Promise.withResolvers<Synthesize>(), number, waiting: 0 }
}
/** For the Worker's `onmessage`. */
export function takeForkTool({ forkTool: number, answer }: ToolReply): void {
  if (request?.number !== number) return
  const { resolve, reject } = request
  request = undefined
  if ("errno" in answer) return reject(new NoForkTool(answer.errno))
  const synthesize = synthesizerOf({ ...answer, url: new URL(answer.url) })
  tool = (source) => synthesize(source).bytes
  resolve(tool)
}
/** `signal` comes when the program doesn't wait any more. */
export async function forkTool(signal: AbortSignal): Promise<Synthesize> {
  if (tool) return tool
  const mine = (request ??= ask())
  mine.waiting++
  try {
    return await untilAborted(mine.promise, signal)
  } finally {
    if (--mine.waiting === 0 && request === mine) giveUp(mine)
  }
}
function giveUp({ number }: Request): void {
  request = undefined
  tell({ forkTool: number, isOver: true })
}
