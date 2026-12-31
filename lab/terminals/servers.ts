/** Requests from the page to servers in here, over ordinary connections. */
import { HttpMethod } from "../../packages/waffle/browser/net/net-constants.ts"
import { type PreviewRequest, type ResponseHead, ResponseParser, type ResponseSink, serializeRequest } from "../../packages/waffle/browser/net/http1.ts"
import type { TableOwner } from "../../packages/waffle/kernel/core/host/table-owner.ts"
import { NetErrno } from "../../packages/waffle/kernel/tables/sockets.ts"
import { Network, NETWORK_BASE } from "../../packages/waffle/kernel/tables/rows.ts"
import { listenersOf } from "../../packages/waffle/tests/kernel/audit/sockets.ts"
import { Lookout } from "../../packages/waffle/kernel/events/lookout.ts"
import { listeningIn } from "../../packages/waffle/kernel/sockets/listening.ts"
import { type Outside, SocketError } from "./outside.ts"

const ignore = (): void => {}

/** Sends one request, and tells `sink` of the answer as it comes. The next bytes are read when it has taken the last ones. */
export async function request(
  outside: Outside,
  port: number,
  asked: PreviewRequest,
  sink: ResponseSink,
  signal?: AbortSignal,
): Promise<void> {
  const server = listeningIn(outside.sockets).find((one) => one.port === port)
  if (!server) throw new SocketError(NetErrno.CONNREFUSED)
  const connection = await outside.dial(server)
  const stop = (): void => void connection.close()
  signal?.addEventListener("abort", stop)
  let taken: void | Promise<void> = undefined
  const data = (chunk: Uint8Array<ArrayBuffer>): void => void (taken = sink.data(chunk))
  const parser = new ResponseParser(
    {
      head: (head) => sink.head(head),
      data,
      end: () => sink.end(),
      error: (message) => sink.error(message),
    },
    asked.method.toUpperCase() === HttpMethod.Head,
  )
  try {
    // A server may answer before it has read everything.
    connection.write(serializeRequest(asked, `localhost:${port}`)).catch(ignore)
    while (!parser.done) {
      const bytes = await connection.read()
      if (bytes) parser.push(bytes)
      else parser.end()
      await taken
    }
  } finally {
    signal?.removeEventListener("abort", stop)
    await connection.close()
  }
}
export interface Answer extends ResponseHead {
  readonly body: Uint8Array
}
/** The same with the whole answer at once. */
export async function answerOf(
  outside: Outside,
  port: number,
  asked: PreviewRequest,
): Promise<Answer> {
  const chunks: Uint8Array<ArrayBuffer>[] = []
  let head: ResponseHead | undefined
  let wrong: string | undefined
  await request(outside, port, asked, {
    head: (found) => void (head = found),
    data: (chunk) => void chunks.push(chunk.slice()),
    end: ignore,
    error: (message) => void (wrong = message),
  })
  if (wrong !== undefined || !head) throw new Error(wrong ?? "no answer")
  return { ...head, body: new Uint8Array(await new Blob(chunks).arrayBuffer()) }
}

/** Calls `onChange` with the servers that there are, now and whenever one comes or goes. Answers how to end that. */
export function watchServers(
  kernel: Pick<TableOwner, "words">,
  onChange: (servers: readonly { port: number; number: number }[]) => void,
): () => void {
  let last = ""
  const lookout = new Lookout(kernel.words, NETWORK_BASE + Network.Listeners, () => {
    const found = listenersOf(kernel)
    const text = JSON.stringify(found)
    if (text !== last) onChange(found)
    last = text
  })
  return () => lookout.stop()
}
