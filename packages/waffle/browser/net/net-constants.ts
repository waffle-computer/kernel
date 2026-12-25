// Value domains shared by the guest network bridge, its helper and the page-side sockets.
// No imports, so every party (guest worker, helper, page, service worker) can load it.

/** `PeerAddr.family` wire values. */
export const IpFamily = {
  V4: "IPv4",
  V6: "IPv6",
} as const
export type IpFamily = (typeof IpFamily)[keyof typeof IpFamily]

/** Where the C library asks for names. The kernel's own name server has it, and no program. */
export const DNS_PORT = 53

/** Byte lengths of a binary IP address. */
export const IPV4_BYTES = 4
export const IPV6_BYTES = 16

/** `lookup` family option and result values; `Any` only appears as a request. */
export const LookupFamily = {
  Any: 0,
  V4: 4,
  V6: 6,
} as const
export type LookupFamily = (typeof LookupFamily)[keyof typeof LookupFamily]

/** Upper-case HTTP methods the bridge treats specially. */
export const HttpMethod = {
  Get: "GET",
  Head: "HEAD",
} as const
export type HttpMethod = (typeof HttpMethod)[keyof typeof HttpMethod]

/** States of a page-owned outbound TCP socket. */
export const OutboundState = {
  Connecting: "connecting",
  Opening: "opening",
  Open: "open",
  Closing: "closing",
  Failed: "failed",
  Closed: "closed",
} as const
