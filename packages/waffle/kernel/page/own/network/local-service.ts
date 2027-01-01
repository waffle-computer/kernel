/**
 * What programs say to a service of the page, over a Unix socket on one side and a `MessagePort` on the other. The service
 * may be in another Worker. Nothing is read from a program before the service asks for it, and a `send` is answered once
 * there was room, so neither side can fill the page's memory.
 */
import { EAGAIN, EBADF, ECANCELED, EINVAL } from "../../../../core/control/errno.ts"
import { MessageChannelConstructor } from "../../../../proc/intrinsics/channels.ts"
import { FILES_PER_MESSAGE } from "../../../abi/socket-wire.ts"
import type { Image } from "../../../graphics/messages.ts"
import type { Connection, Outside } from "../../../sockets/outside.ts"
import { LocalOp, type LocalSocketEvent, type LocalSocketRequest } from "../../types/network.ts"
import { errnoOf } from "./service/errors.ts"
import type { ListenerFiles } from "./service/files.ts"
import { MOST_BYTES } from "./service/input.ts"
import { type Received, receiveInto, sendWith } from "./service/messages.ts"
import { type FileAnswer, type FileRequest, FileRequests } from "./service/requests.ts"

type Request<Op extends LocalSocketRequest["op"]> = LocalSocketRequest & { readonly op: Op }
type Send = Request<typeof LocalOp.Send>
type Receive = Request<typeof LocalOp.Receive>
type Answer = FileAnswer & Partial<Received>

export interface ServiceParts {
  /** What the service has open. It ends with the service. */
  readonly files: ListenerFiles
  readonly graphics: { isEligible(peer: Image): boolean }
  /** The service has closed its end of the port, or its Worker is gone. Not every browser says so. */
  readonly lost: () => void
}

/** One program that has connected. */
interface Client {
  readonly number: number
  readonly connection: Connection
  /** What the service has asked for and has no answer to: one request for each direction at the most. */
  readonly asked: Map<LocalSocketRequest["op"], Promise<void>>
  isClosed: boolean
}

export class LocalService {
  private readonly channel = new MessageChannelConstructor()
  private readonly clients = new Map<number, Client>()
  private readonly requests: FileRequests
  /** What the service has asked for about files and pipes and has no answer to. */
  private readonly filing = new Set<Promise<void>>()
  /** No number is given out twice. */
  private last = 0
  private ending: Promise<void> | undefined

  constructor(
    private readonly outside: Outside,
    private readonly listener: Connection,
    private readonly parts: ServiceParts,
  ) {
    const { port1 } = this.channel
    this.requests = new FileRequests(parts.files)
    port1.onmessage = ({ data }: MessageEvent<LocalSocketRequest>) => this.hear(data)
    port1.addEventListener("close", parts.lost)
    // It rejects when the listener is closed.
    outside.acceptAll(listener, (connection) => void this.welcome(connection)).catch(() => {})
  }
  /** The service's end. */
  get port(): MessagePort {
    return this.channel.port2
  }
  /** Every connection ends, also those that no service has heard of yet. Settled when nothing is left. */
  close(): Promise<void> {
    return (this.ending ??= this.end())
  }
  private async end(): Promise<void> {
    const { channel, listener, parts } = this
    channel.port1.removeEventListener("close", parts.lost)
    try {
      await listener.close()
      await Promise.all(Array.from(this.clients.values(), (client) => this.dismiss(client)))
    } finally {
      // No message holds a file any more.
      await this.endFiles()
    }
  }
  private async endFiles(): Promise<void> {
    try {
      await this.parts.files.end()
    } finally {
      await Promise.all(this.filing)
      refuseAll(this.channel.port1)
    }
  }

  private async welcome(connection: Connection): Promise<void> {
    if (this.ending) return connection.close()
    const number = ++this.last
    const client: Client = { number, connection, asked: new Map(), isClosed: false }
    this.clients.set(number, client)
    const peer = await this.outside.peerOf(connection).catch(() => undefined)
    // It is closed already when the end of the listener came first.
    if (!peer) return
    const { image, ...credentials } = peer
    const accepted = { op: LocalOp.Accepted, client: number, credentials } as const
    if (image === 0) return this.post(accepted)
    const graphicsEligible = this.parts.graphics.isEligible(peer)
    this.post({ ...accepted, generation: image, graphicsEligible })
  }
  private async dismiss(client: Client): Promise<void> {
    client.isClosed = true
    this.clients.delete(client.number)
    await client.connection.close()
    // Their answers come before the one to `close`.
    await Promise.all(client.asked.values())
  }

  private hear(request: LocalSocketRequest): void {
    const { id } = request
    if (this.ending) return this.reply(id, ECANCELED)
    if (!("client" in request)) return this.file(request)
    const client = this.clients.get(request.client)
    if (!client) return this.reply(id, EBADF)
    if (request.op === LocalOp.Close) return void this.dismiss(client).then(() => this.reply(id, 0))
    if (client.asked.has(request.op)) return this.reply(id, EAGAIN)
    const wrong = request.op === LocalOp.Send ? wrongSend(request) : wrongReceive(request)
    if (wrong !== 0) return this.reply(id, wrong)
    client.asked.set(request.op, this.serve(client, request))
  }
  private file(request: FileRequest): void {
    const { id } = request
    const asked = this.requests.answer(request).then(
      (answer) => this.reply(id, 0, answer),
      (error: unknown) => this.reply(id, errnoOf(error)),
    )
    this.filing.add(asked)
    void asked.finally(() => this.filing.delete(asked))
  }
  private async serve(client: Client, request: Send | Receive): Promise<void> {
    const { id, op } = request
    const work = op === LocalOp.Send ? this.sent(client, request) : this.received(client, request)
    const [errno, answer] = await work.then(
      (answer) => [0, answer] as const,
      (error: unknown) => [client.isClosed ? ECANCELED : errnoOf(error), {}] as const,
    )
    client.asked.delete(op)
    this.reply(id, errno, answer)
  }

  private async sent({ connection }: Client, { data, handles = [] }: Send): Promise<Answer> {
    return { count: await sendWith(this.parts.files, connection, data, handles) }
  }
  /** No bytes when the program has sent its last ones. */
  private received({ connection }: Client, { length, capacity }: Receive): Promise<Answer> {
    return receiveInto(this.parts.files, connection, length, Math.min(capacity, FILES_PER_MESSAGE))
  }

  private reply(id: number, errno: number, answer: Answer = {}): void {
    // The bytes are the page's own copy already, so they need no other one.
    this.post({ ...answer, op: LocalOp.Reply, id, errno }, answer.data ? [answer.data.buffer] : [])
  }
  private post(event: LocalSocketEvent, moved: Transferable[] = []): void {
    this.channel.port1.postMessage(event, moved)
  }
}

/**
 * What the service has asked by then can still be on its way, and nothing tells which request is the last one. So the port
 * goes on answering, until the service closes its end. This is a function of its own, because it may keep nothing of a
 * runtime that has ended.
 */
function refuseAll(port: MessagePort): void {
  port.onmessage = ({ data }: MessageEvent<LocalSocketRequest>) => {
    const answer: LocalSocketEvent = { op: LocalOp.Reply, id: data.id, errno: ECANCELED }
    port.postMessage(answer)
  }
}

const isCount = (count: number): boolean =>
  Number.isInteger(count) && count > 0 && count <= MOST_BYTES
/** An errno, or 0. */
function wrongSend({ data, handles = [] }: Send): number {
  if (!(data instanceof Uint8Array) || !isCount(data.length)) return EINVAL
  return Array.isArray(handles) && handles.length <= FILES_PER_MESSAGE ? 0 : EINVAL
}
function wrongReceive({ length, capacity }: Receive): number {
  return isCount(length) && Number.isInteger(capacity) && capacity >= 0 ? 0 : EINVAL
}
