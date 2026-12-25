/** Which addresses are those of this computer. Programs, the page's lookup and the way out all have to agree about it. */
import { IPV4_BYTES, IPV6_BYTES } from "./net-constants.js"

const LOOPBACK4 = 127
const LOOPBACK6 = 1
/** What comes before an address of IPv4 in its form for IPv6. */
const MAPPED_PREFIX = Uint8Array.of(0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0xff, 0xff)

const isZero = (bytes: Uint8Array): boolean => bytes.every((byte) => byte === 0)

/** Whether it is an address of IPv4 in its form for IPv6, as `::ffff:192.0.2.1`. */
export function isMapped(host: Uint8Array): boolean {
  return host.length === IPV6_BYTES && MAPPED_PREFIX.every((byte, at) => host[at] === byte)
}
/** Such an address as the one of IPv4 that it stands for, and any other as it is. */
export function unmapped(host: Uint8Array): Uint8Array {
  return isMapped(host) ? host.subarray(MAPPED_PREFIX.length) : host
}
/** Whether it stands for every address of this computer. */
export function isWildcard(host: Uint8Array): boolean {
  return isZero(unmapped(host))
}
/** Whether a program that names it means this computer. As on Linux, that is so for the wildcards too. */
export function isOwnAddress(host: Uint8Array): boolean {
  const plain = unmapped(host)
  if (isZero(plain)) return true
  if (plain.length === IPV4_BYTES) return plain[0] === LOOPBACK4
  return isZero(plain.subarray(0, -1)) && plain.at(-1) === LOOPBACK6
}
