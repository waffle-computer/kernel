/** Other computers that know names, as a test plays them. */
import type { NetworkEgress } from "../../../../../browser/net/outbound.ts"
import { ipv4, ipv6, Rcode, responseWith, type Rr, RrType } from "../../../../dns-lab.ts"

const HEADER_BYTES = 12
const TTL = 60
const decoder = new TextDecoder()

/** What they know about one name. */
interface Known {
  readonly A?: readonly string[]
  readonly AAAA?: readonly string[]
  /** The answer to every question. */
  readonly rcode?: number
  /** So many of the first questions of each type fail. */
  readonly failures?: number
  /** Nobody answers. */
  readonly isSilent?: boolean
}
export type Zone = Readonly<Record<string, Known>>

export interface Question {
  readonly name: string
  readonly type: number
  /** Aborted when nobody wants the answer any more. */
  readonly signal: AbortSignal
}

/** Every name that isn't in `zone` doesn't exist. */
export class Names {
  readonly asked: Question[] = []
  constructor(private readonly zone: Zone) {}

  readonly way: NetworkEgress = {
    resolve: async (message, signal) => {
      const { name, type } = questionOf(message)
      this.asked.push({ name, type, signal })
      const known = this.zone[name]
      if (known?.isSilent) return new Promise(() => {})
      return this.answer(message, name, type, known)
    },
  }
  about(name: string): Question[] {
    return this.asked.filter((question) => question.name === name)
  }

  private answer(
    message: Uint8Array,
    name: string,
    type: number,
    known: Known | undefined,
  ): Uint8Array {
    if (!known) return responseWith(message, [], Rcode.NxDomain)
    const { A = [], AAAA = [], rcode = Rcode.NoError, failures = 0 } = known
    const before = this.about(name).filter((question) => question.type === type).length - 1
    if (before < failures) return responseWith(message, [], Rcode.ServFail)
    const data = type === RrType.A ? A.map(ipv4) : AAAA.map(ipv6)
    const records = data.map((data): Rr => ({ name, type, ttl: TTL, data }))
    return responseWith(message, rcode === Rcode.NoError ? records : [], rcode)
  }
}

function questionOf(message: Uint8Array): { readonly name: string; readonly type: number } {
  const labels: string[] = []
  let at = HEADER_BYTES
  for (let length = message[at]!; length > 0; length = message[at]!) {
    labels.push(decoder.decode(message.subarray(at + 1, at + 1 + length)))
    at += length + 1
  }
  return { name: labels.join(".").toLowerCase(), type: message[at + 2]! }
}
