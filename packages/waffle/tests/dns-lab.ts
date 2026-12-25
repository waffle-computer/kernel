// Builds DNS queries and answers, byte by byte.

/** RR TYPE values the answers use (RFC 1035 §3.2.2, RFC 3596). */
export const RrType = { A: 1, CNAME: 5, MX: 15, AAAA: 28 } as const
export const Rcode = { NoError: 0, ServFail: 2, NxDomain: 3, Refused: 5 } as const
const CLASS_IN = 1
const HEADER_BYTES = 12
const FLAG_RESPONSE = 0x8000
const FLAG_AUTHORITATIVE = 0x0400
const FLAG_TRUNCATED = 0x0200
const FLAG_RD = 0x0100
const FLAG_RA = 0x0080

const encoder = new TextEncoder()

function u16(value: number): number[] {
  return [value >> 8, value & 0xff]
}

function u32(value: number): number[] {
  return [value >>> 24, (value >>> 16) & 0xff, (value >>> 8) & 0xff, value & 0xff]
}

export function encodeName(name: string): number[] {
  const labels = name.replace(/\.$/, "").split(".").filter(Boolean)
  return labels
    .flatMap((label) => {
      const bytes = Array.from(encoder.encode(label))
      return [bytes.length].concat(bytes)
    })
    .concat([0])
}

export function ipv4(address: string): number[] {
  return address.split(".").map(Number)
}

export function ipv6(address: string): number[] {
  const [head = "", tail = ""] = address.split("::")
  const groups = (text: string) => (text ? text.split(":").map((part) => parseInt(part, 16)) : [])
  const left = groups(head)
  const right = address.includes("::") ? groups(tail) : []
  const words = left.concat(
    Array.from({ length: 8 - left.length - right.length }, () => 0),
    right,
  )
  return words.flatMap(u16)
}

/** A standard recursive query for `name` and `type`. */
export function query(name: string, type: number): Uint8Array {
  const header = u16(0x1234).concat(u16(FLAG_RD), u16(1), u16(0), u16(0), u16(0))
  return new Uint8Array(header.concat(encodeName(name), u16(type), u16(CLASS_IN)))
}

/** Where the question of a message ends. */
function questionEnd(message: Uint8Array): number {
  let at = HEADER_BYTES
  while (message[at]! !== 0) at += message[at]! + 1
  return at + 5
}

/** One Answer-section record with its own owner name. */
export interface Rr {
  readonly name: string
  readonly type: number
  readonly ttl: number
  readonly data: readonly number[]
  readonly qclass?: number
}

/** A NOERROR (or `rcode`) response to `request` whose Answer section is exactly `records`. */
export function responseWith(
  request: Uint8Array,
  records: readonly Rr[],
  rcode: number = Rcode.NoError,
): Uint8Array {
  const rd = ((request[2]! << 8) | request[3]!) & FLAG_RD
  const flags = FLAG_RESPONSE | FLAG_AUTHORITATIVE | rd | FLAG_RA | rcode
  const head = Array.from(request.subarray(0, 2)).concat(
    u16(flags),
    u16(1),
    u16(records.length),
    u16(0),
    u16(0),
  )
  const answers = records.flatMap((record) =>
    encodeName(record.name).concat(
      u16(record.type),
      u16(record.qclass ?? CLASS_IN),
      u32(record.ttl),
      u16(record.data.length),
      record.data,
    ),
  )
  return new Uint8Array(
    head.concat(Array.from(request.subarray(HEADER_BYTES, questionEnd(request))), answers),
  )
}

/** A copy of `message` with TC set, as an upstream marks a reply it cut short. */
export function truncated(message: Uint8Array): Uint8Array {
  const copy = message.slice()
  copy[2] = copy[2]! | (FLAG_TRUNCATED >> 8)
  return copy
}
