/**
 * The name server of this computer: an ordinary user of port 53 on localhost, where the C library asks. It hands each
 * question to the `resolve` that the asking program's connections would leave through, and keeps the names that the
 * addresses in the answers came from. The relay lets a program connect to an address only with a name that has it.
 */
import {
  DNS_UDP_MAX,
  DnsRcode,
  type DnsQuery,
  errorReply,
  readAddressAnswers,
  readQuery,
  readResponse,
  truncatedReply,
  withId,
} from "../../browser/net/dns-message.ts"
import { NameHints } from "../../browser/net/name-hints.ts"
import type { NetworkEgress, NetResolve } from "../../browser/net/outbound.ts"
import { Errno, Socket as K, newAddress, newReceived, SocketType } from "../core.ts"
import { type Connection, type KnownNames, type Outside, SocketError } from "./outside.ts"

export const DNS_PORT = 53
/** Half of the time after which the C library asks again. */
const ANSWER_MS = 2000
const MOST_QUESTIONS = 64
const MOST_STREAMS = 16
/** A stream closes when it has asked nothing for so long. */
const IDLE_MS = 10_000
/** Over a stream each message comes after its length. */
const LENGTH_BYTES = 2
const IDS = 0x10000
const ignore = (): void => {}

class NameServer implements KnownNames {
  private readonly hints = new NameHints()
  /** Questions without an answer yet, and streams that are open. */
  private asked = 0
  private streams = 0
  private nextId = Math.floor(Math.random() * IDS)
  constructor(private readonly outside: Outside) {}

  async start(): Promise<this> {
    const { outside } = this
    const { sockets } = outside
    const [datagrams, listener] = [await outside.socket(SocketType.DGRAM), await outside.socket()]
    try {
      for (const socket of [datagrams, listener])
        await outside.must(socket, (file) =>
          sockets.bind(file, { ...newAddress(), port: DNS_PORT }),
        )
      await outside.must(listener, (file) => sockets.listen(file, MOST_STREAMS))
    } catch (error) {
      // The next gateway tries again.
      await Promise.all([datagrams.close(), listener.close()])
      throw error
    }
    void this.serveDatagrams(datagrams).catch(ignore)
    void this.serveStreams(listener).catch(ignore)
    return this
  }
  namesOf(way: NetworkEgress, host: string): readonly string[] | undefined {
    return this.hints.names(way, host)
  }

  private async serveDatagrams(socket: Connection): Promise<void> {
    const { outside } = this
    const [into, from] = [new Uint8Array(DNS_UDP_MAX), newReceived()]
    for (;;) {
      const count = await outside.on(socket, (file) =>
        outside.sockets.receive(outside.slot, file, false, into, false, from),
      )
      if (count === -Errno.AGAIN) await socket.news()
      else if (count < 0) throw new SocketError(-count)
      else if (from.length === count)
        void this.answerTo(
          socket,
          { ...newAddress(), domain: from.domain, port: from.port },
          into.slice(0, count),
          outside.wayOf(from.pid),
        ).catch(ignore)
    }
  }
  private async answerTo(
    socket: Connection,
    to: ReturnType<typeof newAddress>,
    message: Uint8Array,
    way: NetworkEgress | undefined,
  ): Promise<void> {
    const { outside } = this
    const answer = await this.answer(message, true, way)
    if (answer)
      await outside.on(socket, (file) => outside.sockets.send(outside.slot, file, answer, to))
  }

  private async serveStreams(listener: Connection): Promise<void> {
    for (;;) {
      const stream = await this.outside.accept(listener)
      if (this.streams < MOST_STREAMS) void this.serveStream(stream).catch(ignore)
      else await stream.close()
    }
  }
  /** Its questions are answered one after another. The C library asks one per stream. */
  private async serveStream(stream: Connection): Promise<void> {
    const { outside } = this
    const way = outside.wayOf(
      await outside.on(stream, (file) =>
        outside.sockets.get(outside.sockets.socketOf(file), K.PeerPid),
      ),
    )
    let idle = setTimeout(() => void stream.close(), IDLE_MS)
    this.streams++
    try {
      for (
        let read = await next(stream, new Uint8Array(0));
        read;
        read = await next(stream, read.rest)
      ) {
        clearTimeout(idle)
        const answer = await this.answer(read.message, false, way)
        idle = setTimeout(() => void stream.close(), IDLE_MS)
        if (answer) await stream.write(framed(answer))
      }
    } finally {
      this.streams--
      clearTimeout(idle)
      await stream.close()
    }
  }

  /** The answer to one message, or none when it is not a question. */
  private async answer(
    message: Uint8Array,
    isDatagram: boolean,
    way: NetworkEgress | undefined,
  ): Promise<Uint8Array | undefined> {
    const reading = readQuery(message, isDatagram)
    if (!reading?.query) return reading?.reply
    const { query } = reading
    const answer =
      (await this.ask(query, message, way).catch(ignore)) ?? errorReply(query, DnsRcode.ServFail)
    return isDatagram && answer.length > query.udpLimit ? truncatedReply(query, answer) : answer
  }
  /** What another computer says, if that is an answer to this question. */
  private async ask(
    query: DnsQuery,
    message: Uint8Array,
    way: NetworkEgress | undefined,
  ): Promise<Uint8Array | undefined> {
    if (!way?.resolve || this.asked >= MOST_QUESTIONS) return undefined
    this.asked++
    const id = (this.nextId = (this.nextId + 1) % IDS)
    try {
      const answer = await within(way.resolve, withId(message, id))
      const read = readResponse(answer)
      if (read?.id !== id || read.question.key !== query.question.key) return undefined
      const named = readAddressAnswers(answer)
      if (named) this.hints.learn(way, named.name, named.answers)
      return withId(answer, query.id)
    } finally {
      this.asked--
    }
  }
}

/** Gives up when the answer takes too long, also when `resolve` does not. */
async function within(resolve: NetResolve, message: Uint8Array): Promise<Uint8Array> {
  const abort = new AbortController()
  const late = new Promise<never>((_, reject) =>
    abort.signal.addEventListener("abort", () => reject(abort.signal.reason as Error)),
  )
  const timer = setTimeout(() => abort.abort(), ANSWER_MS)
  try {
    return await Promise.race([resolve(message, abort.signal), late])
  } finally {
    clearTimeout(timer)
  }
}
/** The next whole message after the bytes that were read already, and those after it. */
async function next(
  stream: Connection,
  rest: Uint8Array,
): Promise<{ message: Uint8Array; rest: Uint8Array } | undefined> {
  for (;;) {
    const end = rest.length < LENGTH_BYTES ? Infinity : LENGTH_BYTES + ((rest[0]! << 8) | rest[1]!)
    if (end > LENGTH_BYTES + DNS_UDP_MAX && end !== Infinity) return undefined
    if (rest.length >= end)
      return { message: rest.slice(LENGTH_BYTES, end), rest: rest.subarray(end) }
    const more = await stream.read()
    if (!more) return undefined
    const joined = new Uint8Array(rest.length + more.length)
    joined.set(rest)
    joined.set(more, rest.length)
    rest = joined
  }
}
function framed(message: Uint8Array): Uint8Array {
  const bytes = new Uint8Array(LENGTH_BYTES + message.length)
  new DataView(bytes.buffer).setUint16(0, message.length)
  bytes.set(message, LENGTH_BYTES)
  return bytes
}

/** Start the name server among the sockets of `outside`. */
export const serveNames = (outside: Outside): Promise<KnownNames> => new NameServer(outside).start()
