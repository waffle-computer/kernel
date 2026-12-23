// The ABI-neutral socket address `runtime_net` carries, read and written by the page's router.
import { rethrowStackExhaustion } from "../../proc/intrinsics/core.js"
import { inetNtop, inetPton4, inetPton6 } from "./lookup/inet-text.js"
import { IPV6_BYTES } from "./net-constants.js"
import {
  NET_DOMAIN_INET4,
  NET_DOMAIN_INET6,
  NET_DOMAIN_UNIX,
  NET_INET4_WIRE_LEN,
  NET_INET6_WIRE_LEN,
  NET_UNIX_PATH_MAX,
  type WireSockAddr,
} from "./socket-lane-layout.js"

const utf8Encoder = new TextEncoder()
const utf8FatalDecoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })

function bytesToBinaryString(bytes: Uint8Array): string {
  let out = ""
  for (let i = 0; i < bytes.byteLength; i++) {
    out += String.fromCharCode(bytes[i]!)
  }
  return out
}

type InetSockAddr = Exclude<WireSockAddr, { readonly domain: typeof NET_DOMAIN_UNIX }>

/** Domain, big-endian port, address bytes, then IPv6's little-endian scope id. */
const PORT_OFFSET = 1
const ADDRESS_OFFSET = 3
const SCOPE_OFFSET = ADDRESS_OFFSET + IPV6_BYTES
const PORT_MAX = 65_535

function encodeInet(addr: InetSockAddr): Uint8Array | undefined {
  const v6 = addr.domain === NET_DOMAIN_INET6
  const ip = v6 ? inetPton6(addr.address, true) : inetPton4(addr.address, true)
  if (!ip || !Number.isInteger(addr.port) || addr.port < 0 || addr.port > PORT_MAX) return undefined
  const out = new Uint8Array(v6 ? NET_INET6_WIRE_LEN : NET_INET4_WIRE_LEN)
  const view = new DataView(out.buffer)
  out[0] = addr.domain
  view.setUint16(PORT_OFFSET, addr.port)
  out.set(ip, ADDRESS_OFFSET)
  if (addr.domain === NET_DOMAIN_INET6) view.setUint32(SCOPE_OFFSET, addr.scopeId >>> 0, true)
  return out
}

function decodeInet(bytes: Uint8Array, v6: boolean): WireSockAddr | undefined {
  if (bytes.byteLength !== (v6 ? NET_INET6_WIRE_LEN : NET_INET4_WIRE_LEN)) return undefined
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const port = view.getUint16(PORT_OFFSET)
  const address = inetNtop(bytes.subarray(ADDRESS_OFFSET, v6 ? SCOPE_OFFSET : undefined))
  if (!v6) return { domain: NET_DOMAIN_INET4, address, port }
  return { domain: NET_DOMAIN_INET6, address, port, scopeId: view.getUint32(SCOPE_OFFSET, true) }
}

/** Encode a `WireSockAddr` into the ABI-neutral wire format (`N1-DESIGN.md` §4.7). */
export function encodeWireSockAddr(addr: WireSockAddr): Uint8Array | undefined {
  if (addr.domain !== NET_DOMAIN_UNIX) return encodeInet(addr)
  const raw = addr.pathBytes ?? utf8Encoder.encode(addr.path)
  if (raw.byteLength > NET_UNIX_PATH_MAX) return undefined
  const out = new Uint8Array(1 + raw.byteLength)
  out[0] = NET_DOMAIN_UNIX
  out.set(raw, 1)
  return out
}

/** Decode an ABI-neutral wire socket address buffer (`N1-DESIGN.md` §4.7). */
export function decodeWireSockAddr(bytes: Uint8Array): WireSockAddr | undefined {
  if (bytes.byteLength < 1) return undefined
  const domain = bytes[0]!
  if (domain === NET_DOMAIN_INET4 || domain === NET_DOMAIN_INET6)
    return decodeInet(bytes, domain === NET_DOMAIN_INET6)
  if (domain === NET_DOMAIN_UNIX) {
    const pathBytes = bytes.slice(1)
    if (pathBytes.byteLength > NET_UNIX_PATH_MAX) return undefined
    const isAbstract = pathBytes.byteLength > 0 && pathBytes[0] === 0
    try {
      return { domain: 3, path: utf8FatalDecoder.decode(pathBytes), pathBytes }
    } catch (error) {
      rethrowStackExhaustion(error)
      // Non-UTF-8 raw bytes: prefix abstract keys with \0\ud800 so they never collide with valid UTF-8,
      // and non-abstract keys with \ud800 (never \0) so first-byte classification stays exact.
      const prefix = isAbstract ? "\0\ud800" : "\ud800"
      return {
        domain: 3,
        path: `${prefix}${bytesToBinaryString(pathBytes)}`,
        pathBytes,
        rawNonUtf8: true,
      }
    }
  }
  return undefined
}
