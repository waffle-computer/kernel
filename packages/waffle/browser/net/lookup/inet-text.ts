// IP address text as a guest's libc reads and prints it: ports of musl 1.2.6's `inet_aton`,
// `inet_pton` and `inet_ntop` (src/network/inet_aton.c, inet_pton.c, inet_ntop.c) as vendored by
// the pinned wasi-libc. Name lookup uses them so a literal parses, and an answer prints, the way
// it does inside a guest. The port works on code units; the C code's bytes are the UTF-8 of the
// same text, and every byte outside ASCII fails these parsers either way.

import { IPV4_BYTES, IPV6_BYTES } from "../net-constants.js"

const IPV6_WORDS = 8
const BYTE_MAX = 0xff
const DOT = "."
const HEX = 16
const MAPPED_WORDS = 6
const MAPPED_PREFIX_BYTES = 10
/** `inet_ntop` prints `::` only for a run of at least four characters (`:0:0`). */
const ZERO_RUN_MIN = 4
/** The length a run must pass to be chosen at all. */
const ZERO_RUN_START = 2

/** True for `::ffff:0:0/96`, which `inet_ntop` prints with a dotted IPv4 tail. */
function isMappedBytes(bytes: Uint8Array): boolean {
  for (let i = 0; i < MAPPED_PREFIX_BYTES; i++) if (bytes[i] !== 0) return false
  return bytes[MAPPED_PREFIX_BYTES] === BYTE_MAX && bytes[MAPPED_PREFIX_BYTES + 1] === BYTE_MAX
}

function zeroSpan(text: string, from: number): number {
  let at = from
  while (text[at] === ":" || text[at] === "0") at++
  return at - from
}

/** `inet_ntop`: dotted IPv4, or IPv6 with musl's choice of the zero run to print as `::`. */
export function inetNtop(bytes: Uint8Array): string {
  if (bytes.byteLength === IPV4_BYTES) return bytes.join(DOT)
  const word = (i: number) => ((bytes[i * 2]! << 8) | bytes[i * 2 + 1]!).toString(HEX)
  const mapped = isMappedBytes(bytes)
  const words = Array.from({ length: mapped ? MAPPED_WORDS : IPV6_WORDS }, (_, i) => word(i))
  const tail = mapped ? [bytes.subarray(IPV6_BYTES - IPV4_BYTES).join(DOT)] : []
  const text = words.concat(tail).join(":")
  // Replace the longest /(^0|:)[:0]{2,}/ with "::"; a run at the start needs one more character
  // to lose to a later one, since it has no leading colon.
  let best = 0
  let max = ZERO_RUN_START
  for (let i = 0; i < text.length; i++) {
    if (i > 0 && text[i] !== ":") continue
    const span = zeroSpan(text, i)
    if (span <= max + (best === 0 ? 1 : 0)) continue
    best = i
    max = span
  }
  if (max < ZERO_RUN_MIN) return text
  return `${text.slice(0, best)}::${text.slice(best + max)}`
}
