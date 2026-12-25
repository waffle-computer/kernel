/** Questions for names that are on their way to a `resolve` of the page. */
import {
  DnsRcode,
  type DnsQuery,
  errorReply,
  readResponse,
  withId,
} from "../../browser/net/dns-message.ts"
import type { NetResolve, NetworkEgress } from "../../browser/net/outbound.ts"

/** Half of the time after which the C library asks again. */
const LIMIT_MS = 2000
const MOST = 64
const IDS = 0x10000

export class Questions {
  private open = 0
  private lastId = Math.floor(Math.random() * IDS)

  /**
   * What `way` answers to the question in `message`. It is `SERVFAIL` when there is no way, when too many questions are open,
   * and when what comes is no answer to this one or comes too late. `signal` ends the wait too.
   */
  async ask(
    query: DnsQuery,
    message: Uint8Array,
    way: NetworkEgress | undefined,
    signal?: AbortSignal,
  ): Promise<Uint8Array> {
    const resolve = this.open < MOST ? way?.resolve : undefined
    const answer = resolve && (await this.answer(query, message, resolve, signal))
    return answer ?? errorReply(query, DnsRcode.ServFail)
  }
  private async answer(
    { id, question }: DnsQuery,
    message: Uint8Array,
    resolve: NetResolve,
    signal: AbortSignal | undefined,
  ): Promise<Uint8Array | undefined> {
    this.open++
    const own = (this.lastId = (this.lastId + 1) % IDS)
    try {
      const answer = await within(resolve, withId(message, own), signal)
      const read = readResponse(answer)
      const isAnswer = read?.id === own && read.question.key === question.key
      return isAnswer ? withId(answer, id) : undefined
    } catch {
      return undefined
    } finally {
      this.open--
    }
  }
}

/** Gives up when the answer takes too long or nobody wants it any more, also when `resolve` does not. */
async function within(
  resolve: NetResolve,
  message: Uint8Array,
  signal: AbortSignal | undefined,
): Promise<Uint8Array> {
  signal?.throwIfAborted()
  const late = new AbortController()
  // As `AbortSignal.timeout` says it. Any other reason means that nobody wants the answer any more.
  const tooLate = (): void => late.abort(new DOMException("No answer in time", "TimeoutError"))
  const timer = setTimeout(tooLate, LIMIT_MS)
  const stop = signal ? AbortSignal.any([signal, late.signal]) : late.signal
  const { promise: stopped, reject } = Promise.withResolvers<never>()
  // `resolve` can end the wait itself and then throw, before anybody waits for this.
  stopped.catch(() => {})
  const giveUp = (): void => reject(stop.reason)
  stop.addEventListener("abort", giveUp, { once: true })
  try {
    return await Promise.race([resolve(message, stop), stopped])
  } finally {
    clearTimeout(timer)
    stop.removeEventListener("abort", giveUp)
  }
}
