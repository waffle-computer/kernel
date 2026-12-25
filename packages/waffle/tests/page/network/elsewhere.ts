/** Other computers that a page plays for its programs: a name server, and a service that sends back what it hears. */
import type {
  NetOutboundStream,
  NetOutboundTarget,
  NetworkEgress,
} from "../../../browser/net/outbound.ts"
import { encodeName, ipv4, ipv6, Rcode, responseWith, RrType } from "../../dns-lab.ts"

/** Record types that only these answers have. */
const RECORD = { A: RrType.A, AAAA: RrType.AAAA, MX: RrType.MX, PTR: 12, TXT: 16 } as const
const HEADER_BYTES = 12
const TTL = 60
/** So many bytes go into one string of a TXT record. */
const STRING_BYTES = 255
/** As many addresses as the C library takes. */
export const MOST_ADDRESSES = 48
const LETTERS = 26
const FIRST_LETTER = 0x61
const encoder = new TextEncoder()
const decoder = new TextDecoder()

type Data = readonly (readonly number[])[]
interface Known {
  readonly records?: Readonly<Record<number, Data>>
  readonly rcode?: number
  /** So many of the first questions of each type fail. */
  readonly failures?: number
  /** The answer is about another name. */
  readonly isWrong?: boolean
  readonly isSilent?: boolean
}
export interface Question {
  readonly tag: string
  readonly name: string
  readonly type: number
  /** Aborted when nobody wants the answer any more. */
  readonly signal: AbortSignal
}

const addresses = (A: readonly string[], AAAA: readonly string[] = []): Known => ({
  records: { [RECORD.A]: A.map(ipv4), [RECORD.AAAA]: AAAA.map(ipv6) },
})
const many = (count: number): string[] =>
  Array.from({ length: count }, (_, at) => `192.0.2.${100 + at}`)
/** `libc-dns.c` checks these letters. */
function text(length: number): Known {
  const letters = Array.from({ length }, (_, at) => FIRST_LETTER + (at % LETTERS))
  const data: number[] = []
  for (let at = 0; at < length; at += STRING_BYTES) {
    const part = letters.slice(at, at + STRING_BYTES)
    data.push(part.length, ...part)
  }
  return { records: { [RECORD.TXT]: [data] } }
}
/** What `libc-dns.c` asks for. A name that isn't here doesn't exist. */
const ZONE: Readonly<Record<string, Known>> = {
  "a.test": addresses(["192.0.2.10"], ["2001:db8::10"]),
  "v4.test": addresses(["192.0.2.11"]),
  "mx.test": {
    records: {
      [RECORD.MX]: [[0, 10].concat(encodeName("mail.mx.test"))],
      [RECORD.TXT]: [[11].concat(Array.from(encoder.encode("hello world")))],
    },
  },
  // More than any datagram may have, so it comes over TCP.
  "big.test": text(6000),
  "medium.test": text(1500),
  "mismatch.test": { ...addresses(["192.0.2.12"]), isWrong: true },
  "slow.test": { isSilent: true },
  "10.2.0.192.in-addr.arpa": { records: { [RECORD.PTR]: [encodeName("a.test")] } },
  "many.test": addresses(many(MOST_ADDRESSES), ["2001:db8::30"]),
  "wide.test": addresses(many(MOST_ADDRESSES + 1)),
  "refused.test": { rcode: Rcode.Refused },
  "servfail.test": { rcode: Rcode.ServFail },
  // The C library sends a question that failed again at once, twice in each round, and in the second round any other.
  "flaky1.test": { ...addresses(["192.0.2.33"]), failures: 1 },
  "flaky2.test": { ...addresses(["192.0.2.34"]), failures: 2 },
  "flaky3.test": { ...addresses(["192.0.2.35"]), failures: 3 },
}

export class Elsewhere {
  readonly questions: Question[] = []
  readonly targets: (NetOutboundTarget & { readonly tag: string })[] = []

  /** A way out with a sign of its own. For it, `who.test` is at `who`, and a service says `tag` first. */
  way(tag: string, who = "192.0.2.1"): NetworkEgress {
    const zone: Readonly<Record<string, Known>> = { ...ZONE, "who.test": addresses([who]) }
    return {
      connect: async (target) => {
        this.targets.push({ ...target, tag })
        return echo(tag, target)
      },
      resolve: (message, signal) => {
        const asked = { tag, ...questionIn(message), signal }
        this.questions.push(asked)
        const known: Known = zone[asked.name] ?? { rcode: Rcode.NxDomain }
        if (known.isSilent) return new Promise(() => {})
        return Promise.resolve(this.answer(message, asked, known))
      },
    }
  }
  /** How often each of these names was asked for. */
  count(names: readonly string[], tag?: string): number[] {
    return names.map((name) => this.about(name, tag).length)
  }
  about(name: string, tag?: string): Question[] {
    return this.questions.filter((one) => one.name === name && (tag ?? one.tag) === one.tag)
  }

  private answer(message: Uint8Array, { tag, name, type }: Question, known: Known): Uint8Array {
    const { records = {}, failures = 0, rcode = Rcode.NoError } = known
    const before = this.about(name, tag).filter((one) => one.type === type).length - 1
    if (before < failures) return responseWith(message, [], Rcode.ServFail)
    const all = (records[type] ?? []).map((data) => ({ name, type, ttl: TTL, data }))
    const answer = responseWith(message, all, rcode)
    // Another first letter in the question.
    if (known.isWrong) answer[HEADER_BYTES + 1]! ^= 1
    return answer
  }
}

/** Says `tag`, and then whatever it hears. */
function echo(tag: string, { host, port }: NetOutboundTarget): NetOutboundStream {
  const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>({
    start: (answer) => answer.enqueue(encoder.encode(tag)),
    transform: (bytes, answer) => answer.enqueue(bytes.slice()),
  })
  return { readable, writable, remote: { address: host, port, family: "IPv4" } }
}
function questionIn(message: Uint8Array): Pick<Question, "name" | "type"> {
  const labels: string[] = []
  let at = HEADER_BYTES
  for (let length = message[at]!; length > 0; length = message[at]!) {
    labels.push(decoder.decode(message.subarray(at + 1, at + 1 + length)))
    at += length + 1
  }
  return {
    name: labels.join(".").toLowerCase(),
    type: (message[at + 1]! << 8) | message[at + 2]!,
  }
}
