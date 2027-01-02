/** What programs say in the calls of `runtime_net`, see docs/host-abi.md. The numbers of TypeScript and Rust are these. */
import { PATH_MAX } from "./wire.ts"

/** Above the type of a socket in `socket` and `socketpair`. The flags of `accept4` are the same. */
export enum TypeFlag {
  BASE = 0xff,
  CLOEXEC = 0x2000,
  NONBLOCK = 0x4000,
}
/** Flags of a message, on its way in or out. */
export enum Message {
  PEEK = 1,
  WAITALL = 2,
  CTRUNC = 8,
  TRUNC = 0x20,
  DONTWAIT = 0x40,
  NOSIGNAL = 0x4000,
  CLOEXEC = 0x40000000,
}
export enum Protocol {
  ANY = 0,
  TCP = 6,
  UDP = 17,
}
/** Whose option it is. */
export enum OptionLevel {
  SOCKET = 1,
  TCP = 6,
  IPV6 = 41,
}
/** The options of every socket. */
export enum SocketOption {
  REUSEADDR = 2,
  TYPE = 3,
  ERROR = 4,
  BROADCAST = 6,
  SNDBUF = 7,
  RCVBUF = 8,
  KEEPALIVE = 9,
  LINGER = 13,
  PEERCRED = 17,
  RCVTIMEO = 20,
  SNDTIMEO = 21,
  ACCEPTCONN = 30,
  PROTOCOL = 38,
  DOMAIN = 39,
}
export const TCP_NODELAY = 1
export const IPV6_V6ONLY = 26
/** The domain of no address. With it a datagram socket lets go of its peer in `connect`. */
export const NO_DOMAIN = 0
/** An address begins with its domain. A port follows with its high byte first, and then the host. */
export const INET4_BYTES = 7
export const INET6_BYTES = 23
/** Or a path follows. */
export const LONGEST_ADDRESS = 1 + PATH_MAX
/** The two numbers of `struct linger`. */
export const LINGER_BYTES = 8
/** A time limit: seconds and microseconds. */
export const TIMEVAL_BYTES = 16
/** What `SO_SNDBUF` and `SO_RCVBUF` say. */
export const RING_BYTES = 65536
/** So many open files go with one message, as on Linux (`SCM_MAX_FD`). */
export const FILES_PER_MESSAGE = 253
