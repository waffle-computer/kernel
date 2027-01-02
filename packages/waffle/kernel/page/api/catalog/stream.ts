/** A source function runs in the page. A MessagePort carries its body to the compiler even where a stream can't be transferred. */
import { MessageChannelConstructor } from "../../../../proc/intrinsics/channels.ts"
import type { PreparedIdentity } from "../../../../core/wasi/prepared-receipt.ts"
import { unlessAborted } from "../../../late/aborts.ts"
import {
  checkResponse,
  type Download,
  End,
  piecesOf,
  Failure,
  type StreamFailure,
  WorkerEnded,
} from "../../../late/program-response.ts"
import type { Compiled } from "../../../worker/program.ts"
import { NotRunnable, type Input, type Load } from "./loads.ts"

export interface Compiler {
  compile(
    output: PreparedIdentity,
    port: MessagePort,
    url: Download | undefined,
    signal: AbortSignal,
  ): Promise<Compiled | StreamFailure>
  share(program: Compiled): void
}

/** Only the kernel can say for certain that the verified program itself is at fault. */
export class Refused extends NotRunnable {
  constructor(
    path: string,
    message: string,
    readonly permanent: boolean,
  ) {
    super(path, message)
  }
}
export async function compileFrom(
  compiler: Compiler,
  load: Load,
  path: string,
  output: PreparedIdentity,
  signal: AbortSignal,
): Promise<Compiled> {
  for (let attempt = 0; ; attempt++) {
    const input = await load(signal)
    try {
      return await stream(compiler, input, output, signal, path)
    } catch (error) {
      signal.throwIfAborted()
      if (!(error instanceof WorkerEnded) || attempt > 0) throw error
    }
  }
}

function resultOf(result: Compiled | StreamFailure, path: string): Compiled {
  if (!("failure" in result)) return result
  const { failure, message } = result
  switch (failure) {
    case Failure.INVALID:
      throw new NotRunnable(path, message)
    case Failure.ENGINE:
    case Failure.REFUSED:
      throw new Refused(path, message, failure === Failure.REFUSED)
    case Failure.RANGE:
      throw new RangeError(message)
    case Failure.TYPE:
      throw new TypeError(message)
    case Failure.DOWNLOAD:
      throw new Error(message)
  }
}

export async function stream(
  compiler: Compiler,
  input: Input,
  output: PreparedIdentity,
  signal: AbortSignal,
  path: string,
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
    return resultOf(await unlessAborted(Promise.race([compiling, failed.promise]), signal), path)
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
