/** A source function runs in the page. A MessagePort carries its body to the compiler even where a stream can't be transferred. */
import { MessageChannelConstructor } from "../../../../proc/intrinsics/channels.ts"
import type { PreparedIdentity } from "../../../../core/wasi/prepared-receipt.ts"
import { unlessAborted } from "../../../late/aborts.ts"
import { checkResponse, type Download, End, piecesOf } from "../../../late/program-response.ts"
import type { Compiled } from "../../../worker/program.ts"
import type { Input } from "./loads.ts"

export interface Compiler {
  compile(
    output: PreparedIdentity,
    port: MessagePort,
    url: Download | undefined,
    signal: AbortSignal,
  ): Promise<Compiled>
  share(program: Compiled): void
}

export async function stream(
  compiler: Compiler,
  input: Input,
  output: PreparedIdentity,
  signal: AbortSignal,
): Promise<Compiled> {
  const { port1, port2 } = new MessageChannelConstructor()
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined
  try {
    const failed = Promise.withResolvers<never>()
    let url: Download | undefined
    if (input instanceof Response) {
      reader = input.body?.getReader()
      checkResponse(input)
      if (!reader) throw new Error("Missing program body")
      sendPieces(reader, port1, failed.reject)
    } else if (input instanceof Uint8Array) sendPieces(input, port1, failed.reject)
    else url = input
    signal.throwIfAborted()
    const compiling = compiler.compile(output, port2, url, signal)
    return await unlessAborted(Promise.race([compiling, failed.promise]), signal)
  } catch (error) {
    port1.postMessage(End.STOP)
    void reader?.cancel().catch(() => {})
    throw error
  } finally {
    port1.close()
    port2.close()
  }
}

/** Only the Worker asks for more. Never queue the rest of a large download behind a busy compiler. */
function sendPieces(
  source: ReadableStreamDefaultReader<Uint8Array> | Uint8Array,
  port: MessagePort,
  fail: (why: unknown) => void,
): void {
  const read = piecesOf(source)
  const send = async (): Promise<void> => {
    const piece = await read()
    if (!piece) return port.postMessage(End.DONE)
    // A source may give a view into a much larger buffer, and it still owns that buffer.
    const own = new Uint8Array(piece)
    port.postMessage(own, [own.buffer])
  }
  port.onmessage = () => void send().catch(fail)
}
