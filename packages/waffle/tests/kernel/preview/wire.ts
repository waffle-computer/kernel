/**
 * What the page that owns the runtime and the host of the preview say to each other, over one WebSocket. A message is JSON,
 * except for bytes, which come after the number of their exchange.
 */
import type { PreviewHostOutput } from "../../../preview/preview-host.ts"
import { PreviewFrame } from "../../../preview/preview-protocol.ts"

const NUMBER_BYTES = 4
/** One request, or one connection that is to become something else. */
export interface Open {
  readonly type: "http" | "socket"
  readonly url: string
  readonly method: string
  readonly headers: [string, string][]
}
type Bytes = { readonly type: typeof PreviewFrame.Data; readonly chunk: Uint8Array<ArrayBuffer> }

export type FromHost =
  | { readonly type: "open"; readonly open: Open }
  | { readonly type: typeof PreviewFrame.Pull | typeof PreviewFrame.End }
  | Bytes
export type FromPage = PreviewHostOutput
type Message = FromHost | FromPage
type Wire = string | Uint8Array<ArrayBuffer>

export function packed(exchange: number, message: Message): Wire {
  if (message.type !== PreviewFrame.Data) return JSON.stringify([exchange, message])
  const all = new Uint8Array(NUMBER_BYTES + message.chunk.length)
  new DataView(all.buffer).setUint32(0, exchange)
  all.set(message.chunk, NUMBER_BYTES)
  return all
}
export function unpacked<M extends Message>(wire: string | ArrayBuffer): [number, M | Bytes] {
  if (typeof wire === "string") return JSON.parse(wire) as [number, M]
  const chunk = new Uint8Array(wire.slice(NUMBER_BYTES))
  return [new DataView(wire).getUint32(0), { type: PreviewFrame.Data, chunk }]
}
