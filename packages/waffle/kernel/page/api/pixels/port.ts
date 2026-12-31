/** The page's half of VfsReadRectsClient. The trusted peer receives only packed bytes. */
import { MessageChannelConstructor } from "../../../../proc/intrinsics/channels.ts"
import { Errno, isVfsErrnoError } from "../../../../vfs/errno.ts"
import { ReadRectsPortMessageKind as Kind } from "../../../../vfs/worker/read-rects-port.ts"
import { closePort } from "../../../lane/ports.ts"

type Read = (request: unknown, signal: AbortSignal) => Promise<ArrayBuffer>

export function drawingPort(ending: AbortSignal, read: Read): MessagePort {
  const { port1: port, port2: peer } = new MessageChannelConstructor()
  const stop = new AbortController()
  const { signal } = stop
  const close = (): void => {
    if (signal.aborted) return
    ending.removeEventListener("abort", close)
    port.removeEventListener("close", close)
    port.onmessageerror = null
    stop.abort()
    try {
      port.postMessage({ type: Kind.CLOSED })
    } finally {
      closePort(port)
    }
  }
  const reply = async (id: number, request: unknown): Promise<void> => {
    try {
      const buffer = await read(request, signal)
      if (!signal.aborted) port.postMessage({ type: Kind.REPLY, id, ok: true, buffer }, [buffer])
    } catch (error) {
      if (signal.aborted) return
      const errno = isVfsErrnoError(error) ? error.errno : Errno.EIO
      const message = isVfsErrnoError(error) ? error.message : "Unable to read image"
      port.postMessage({ type: Kind.REPLY, id, ok: false, errno, message })
    }
  }
  port.onmessage = ({ data }: MessageEvent<unknown>) => {
    if (!data || typeof data !== "object" || !("type" in data)) return
    if (data.type !== Kind.REQUEST || !("id" in data)) return
    const { id } = data
    if (typeof id !== "number" || !Number.isSafeInteger(id) || id <= 0) return
    void reply(id, "request" in data ? data.request : undefined)
  }
  port.onmessageerror = close
  port.addEventListener("close", close)
  ending.addEventListener("abort", close, { once: true })
  return peer
}
