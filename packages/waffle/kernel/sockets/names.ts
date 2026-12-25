/**
 * The name server of this computer: an ordinary user of port 53 on localhost, where the C library asks. It hands each
 * question to the `resolve` that the asking program's connections would leave through, and keeps the names that the
 * addresses in the answers came from. The relay lets a program connect to an address only with a name that has it.
 */
import {
  DNS_UDP_MAX,
  type DnsQuery,
  readAddressAnswers,
  readQuery,
  truncatedReply,
} from "../../browser/net/dns-message.ts"
import { NameHints } from "../../browser/net/name-hints.ts"
import { DNS_PORT } from "../../browser/net/net-constants.ts"
import type { NetworkEgress } from "../../browser/net/outbound.ts"
import type { Connection, Datagram, KnownNames, Outside } from "./outside.ts"
import { Questions } from "./questions.ts"

const MOST_STREAMS = 16
/** A stream closes when it has asked nothing for so long. */
const IDLE_MS = 10_000
/** Over a stream each message comes after its length. */
const LENGTH_BYTES = 2
const ignore = (): void => {}
/** Whether whoever asked is still there when `work` is over. The answer comes sooner when they leave. */
type Asker = (work: Promise<unknown>) => Promise<boolean>

class NameServer implements KnownNames {
  private readonly hints = new NameHints()
  private readonly questions = new Questions()
  /** How many are open. */
  private streams = 0
  constructor(private readonly outside: Outside) {}

  async start(): Promise<this> {
    const { outside } = this
    const datagrams = await outside.datagrams(DNS_PORT)
    const listener = await outside.listen(DNS_PORT, MOST_STREAMS).catch(async (error: unknown) => {
      // The next gateway tries again.
      await datagrams.close()
      throw error
    })
    void this.serveDatagrams(datagrams).catch(ignore)
    void outside.acceptAll(listener, (stream) => this.takeStream(stream)).catch(ignore)
    return this
  }
  namesOf(way: NetworkEgress, host: string): readonly string[] | undefined {
    return this.hints.names(way, host)
  }

  private async serveDatagrams(socket: Connection): Promise<void> {
    const into = new Uint8Array(DNS_UDP_MAX)
    for (;;) {
      const question = await this.outside.receive(socket, into)
      if (question.isWhole) void this.answerTo(socket, question).catch(ignore)
    }
  }
  private async answerTo(socket: Connection, question: Datagram): Promise<void> {
    const asker: Asker = (work) => this.outside.outlasts(question, work)
    const answer = await this.answer(question.bytes, true, question.way, asker)
    if (answer) await this.outside.send(socket, answer, question)
  }

  private takeStream(stream: Connection): void {
    const isFull = this.streams >= MOST_STREAMS
    void (isFull ? stream.close() : this.serveStream(stream)).catch(ignore)
  }
  /** Its questions are answered one after another. The C library asks one per stream. */
  private async serveStream(stream: Connection): Promise<void> {
    this.streams++
    const asker: Asker = (work) => stream.outlasts(work)
    let idle = setTimeout(() => void stream.close(), IDLE_MS)
    try {
      const way = await this.outside.wayOfPeer(stream)
      for (
        let read = await next(stream, new Uint8Array(0));
        read;
        read = await next(stream, read.rest)
      ) {
        clearTimeout(idle)
        const answer = await this.answer(read.message, false, way, asker)
        idle = setTimeout(() => void stream.close(), IDLE_MS)
        if (answer) await stream.write(framed(answer))
      }
    } finally {
      this.streams--
      clearTimeout(idle)
      await stream.close()
    }
  }

  /** The answer to one message, or none when it is not a question. It fails when nobody waits for it any more. */
  private async answer(
    message: Uint8Array,
    isDatagram: boolean,
    way: NetworkEgress | undefined,
    asker: Asker,
  ): Promise<Uint8Array | undefined> {
    const reading = readQuery(message, isDatagram)
    if (!reading?.query) return reading?.reply
    const { query } = reading
    const answer = await this.asked(query, message, way, asker)
    const named = way && readAddressAnswers(answer)
    if (named) this.hints.learn(way, named.name, named.answers)
    return isDatagram && answer.length > query.udpLimit ? truncatedReply(query, answer) : answer
  }
  /** The question ends with its asker, and with everything here. */
  private asked(
    query: DnsQuery,
    message: Uint8Array,
    way: NetworkEgress | undefined,
    asker: Asker,
  ): Promise<Uint8Array> {
    return this.outside.endable(async (abort) => {
      const answer = this.questions.ask(query, message, way, abort.signal)
      const isThere = await asker(answer).catch(() => false)
      if (isThere) return answer
      abort.abort()
      throw new Error("whoever asked is gone")
    })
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
