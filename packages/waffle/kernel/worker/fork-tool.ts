/**
 * A Worker's end of the tool that makes what forked processes go on in. It is large, and few programs need it, so the
 * page loads it when one forks, once for all Workers: see `page/fork-tool.ts`.
 */
import { synthesizerOf } from "../../interrupt/wafflify.ts"
import { MessageChannelConstructor } from "../../proc/intrinsics/channels.ts"
import { untilAborted } from "../../core/control/until-aborted.ts"
import type { Synthesize } from "./compile.ts"
import { NoForkTool } from "./fork-errno.ts"

/** To the page. It answers through the port, where a word from here says that nobody waits any more. */
export interface ToolRequest {
  readonly forkTool: MessagePort
}
export type ToolAnswer =
  | { readonly module: WebAssembly.Module; readonly url: string; readonly status?: number }
  | { readonly errno: number }

/** One request, for all programs here that wait for the tool. */
interface Request {
  readonly answer: Promise<Synthesize>
  readonly port: MessagePort
  waiting: number
}
let tool: Synthesize | undefined
let request: Request | undefined

function ask(): Request {
  const { port1, port2 } = new MessageChannelConstructor()
  const { promise, resolve, reject } = Promise.withResolvers<Synthesize>()
  port1.onmessage = ({ data }: MessageEvent<ToolAnswer>) => {
    port1.close()
    request = undefined
    if ("errno" in data) return reject(new NoForkTool(data.errno))
    const synthesize = synthesizerOf({ ...data, url: new URL(data.url) })
    tool = (source) => synthesize(source).bytes
    resolve(tool)
  }
  postMessage({ forkTool: port2 } satisfies ToolRequest, { transfer: [port2] })
  return { answer: promise, port: port1, waiting: 0 }
}
/** `signal` comes when the program doesn't wait any more. */
export async function forkTool(signal: AbortSignal): Promise<Synthesize> {
  if (tool) return tool
  const mine = (request ??= ask())
  mine.waiting++
  try {
    return await untilAborted(mine.answer, signal)
  } finally {
    if (--mine.waiting === 0 && request === mine) giveUp(mine)
  }
}
function giveUp({ port }: Request): void {
  request = undefined
  port.postMessage(undefined)
  port.close()
}
