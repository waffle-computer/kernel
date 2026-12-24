/** What random programs do with sockets, and where a program without code has the arguments of those calls in its memory. */
import {
  INET4_BYTES,
  INET6_BYTES,
  IPV6_V6ONLY,
  LINGER_BYTES,
  Message,
  OptionLevel,
  Protocol,
  SocketOption,
  TCP_NODELAY,
  TIMEVAL_BYTES,
  TypeFlag,
} from "../../../kernel/abi/socket-wire.ts"
import { Domain, SocketType } from "../../../kernel/core-ts/terminals/kernel/sockets.ts"

const NET = "runtime_net"
/** With the types of the arguments, as in `gate.ts`. */
export const SOCKET_IMPORTS = {
  socket: [NET, "socket", "iiii"],
  socketpair: [NET, "socketpair", "iiii"],
  bind: [NET, "bind", "iii"],
  listen: [NET, "listen", "ii"],
  connect: [NET, "connect", "iii"],
  accept4: [NET, "accept4", "iiiii"],
  getsockname: [NET, "getsockname", "iii"],
  getpeername: [NET, "getpeername", "iii"],
  getsockopt: [NET, "getsockopt", "iiiii"],
  setsockopt: [NET, "setsockopt", "iiiii"],
  send: [NET, "send", "iiiii"],
  recv: [NET, "recv", "iiiii"],
  sendto: [NET, "sendto", "iiiiiii"],
  recvfrom: [NET, "recvfrom", "iiiiiiii"],
  sendmsg: [NET, "sendmsg", "iiiiiiiii"],
  recvmsg: [NET, "recvmsg", "iiiiiiiiiii"],
  shutdown: [NET, "shutdown", "ii"],
} as const
export type SocketName = keyof typeof SOCKET_IMPORTS
/** The TypeScript core comes back from these at once, also when a handler is due. */
export const NEVER_WAIT = [
  "socket",
  "socketpair",
  "bind",
  "listen",
  "getsockname",
  "getpeername",
  "getsockopt",
  "setsockopt",
  "shutdown",
] as const satisfies readonly SocketName[]

/** Results of a message, then an address with its length before it, and the value of an option. */
export const [RESULT, FLAGS, COUNT, LENGTH, ADDRESS, VALUE] = [
  256, 260, 264, 268, 272, 352,
] as const
export const ADDRESS_ROOM = VALUE - ADDRESS
const LOOPBACK4 = 127

/** An address as programs give it. */
export const inet = (port: number, host: readonly number[] = [LOOPBACK4, 0, 0, 1]): Uint8Array =>
  Uint8Array.of(Domain.INET4, port >> 8, port & 0xff, ...host)
export function inet6(port: number, host: readonly number[] = [1]): Uint8Array {
  const address = new Uint8Array(INET6_BYTES)
  address.set([Domain.INET6, port >> 8, port & 0xff])
  address.set(host, 3 + 16 - host.length)
  return address
}
/** `name` begins with a zero, or it is a path. */
export const unix = (name: string): Uint8Array =>
  Uint8Array.of(Domain.UNIX, ...new TextEncoder().encode(name))
/** Puts an address of a program into its memory. Answers where it is and how long. */
export function putAddress(
  memory: WebAssembly.Memory,
  address: Uint8Array,
): readonly [number, number] {
  new Uint8Array(memory.buffer).set(address, ADDRESS)
  return [ADDRESS, address.length]
}
/** The next call that tells an address has so much room for it. */
export function putRoom(memory: WebAssembly.Memory, bytes = ADDRESS_ROOM): void {
  new DataView(memory.buffer).setUint32(LENGTH, bytes, true)
}

/** Dice, as `together.ts` has them. */
export interface Rolls {
  below(n: number): number
  of<T>(list: readonly T[]): T
  rarely(n: number): boolean
}
/** A call, and what it needs in the memory of its program before that. */
export interface SocketStep {
  readonly name: SocketName
  readonly args: readonly number[]
  readonly prepare?: (memory: WebAssembly.Memory) => void
}
const [ANY_PORT, ONE, OTHER, NOBODY] = [0, 5000, 5001, 5999] as const
/** For IPv6 alone. Where both families meet, TypeScript has faults, see `left-out.ts`. */
const [SIX, OTHER_SIX] = [6000, 6001] as const
const FAR = [10, 0, 0, 1] as const
/** Mostly those that somebody else in the same few programs uses. */
const ADDRESSES: readonly Uint8Array[] = [
  inet(ONE),
  inet(ONE),
  inet(OTHER),
  inet(ONE, [0, 0, 0, 0]),
  inet(ANY_PORT),
  inet(NOBODY),
  inet(ONE, FAR),
  inet6(SIX),
  inet6(SIX),
  inet6(OTHER_SIX, []),
  inet6(OTHER_SIX),
  inet6(SIX, [2, 1]),
  unix("\0one"),
  unix("\0one"),
  unix("\0two"),
  unix("\0"),
  unix(""),
  unix("/open/socket"),
  unix("/open/socket"),
  unix("socket"),
  unix("/none/socket"),
  unix("/etc/passwd"),
  Uint8Array.of(9, 0, 0),
  inet(ONE).subarray(0, INET4_BYTES - 1),
  new Uint8Array(0),
]
const OPTIONS = [
  [OptionLevel.SOCKET, SocketOption.REUSEADDR],
  [OptionLevel.SOCKET, SocketOption.TYPE],
  [OptionLevel.SOCKET, SocketOption.ERROR],
  [OptionLevel.SOCKET, SocketOption.ERROR],
  [OptionLevel.SOCKET, SocketOption.BROADCAST],
  [OptionLevel.SOCKET, SocketOption.SNDBUF],
  [OptionLevel.SOCKET, SocketOption.RCVBUF],
  [OptionLevel.SOCKET, SocketOption.KEEPALIVE],
  [OptionLevel.SOCKET, SocketOption.LINGER],
  [OptionLevel.SOCKET, SocketOption.LINGER],
  [OptionLevel.SOCKET, SocketOption.PEERCRED],
  [OptionLevel.SOCKET, SocketOption.RCVTIMEO],
  [OptionLevel.SOCKET, SocketOption.SNDTIMEO],
  [OptionLevel.SOCKET, SocketOption.ACCEPTCONN],
  [OptionLevel.SOCKET, SocketOption.PROTOCOL],
  [OptionLevel.SOCKET, SocketOption.DOMAIN],
  [OptionLevel.SOCKET, 77],
  [OptionLevel.TCP, TCP_NODELAY],
  [OptionLevel.TCP, 77],
  [OptionLevel.IPV6, IPV6_V6ONLY],
  [77, 1],
] as const
/** Up to more than one step of the kernel has, and more than a datagram can be. */
const BYTES = [0, 1, 5, 100, 4096, 4097, 8192, 8193, 20_000, 65_507, 65_508, 70_000] as const
const BUFFER = 4096

/** Bytes in the way that `together.ts` fills a list. */
function fill(memory: WebAssembly.Memory, bytes: number, from: number): void {
  const at = new Uint8Array(memory.buffer, BUFFER, bytes)
  for (let i = 0; i < bytes; i++) at[i] = from + i + (i >>> 8)
}
const DOMAINS = [Domain.INET4, Domain.INET4, Domain.INET4, Domain.INET6, Domain.UNIX, 7] as const
const TYPES = [SocketType.STREAM, SocketType.STREAM, SocketType.DGRAM, SocketType.DGRAM, 5] as const
const PROTOCOLS = [Protocol.ANY, Protocol.ANY, Protocol.ANY, Protocol.TCP, Protocol.UDP] as const
const SEND_FLAGS = [0, 0, 0, Message.DONTWAIT, Message.NOSIGNAL, Message.PEEK] as const
const RECEIVE_FLAGS = [
  0,
  0,
  0,
  Message.PEEK,
  Message.DONTWAIT,
  Message.WAITALL,
  Message.TRUNC,
  Message.PEEK | Message.DONTWAIT,
  Message.WAITALL | Message.DONTWAIT,
  Message.CTRUNC,
] as const
/** Words that are a value of every option: on, off, and a `linger` that drops everything. */
const VALUES = [[0], [1], [1, 0], [1, 5], [0, 0]] as const

/**
 * A step with whatever is behind `fd`. `most` bytes go out at once: in TypeScript a write of which a part is out goes on after some
 * handlers. Nobody sets a time limit here, because each side has a clock of its own.
 */
export function socketStep(dice: Rolls, fd: number, most: number, from: number): SocketStep {
  const quick = dice.rarely(3) ? TypeFlag.NONBLOCK : 0
  const address = dice.of(ADDRESSES)
  const named = (name: SocketName): SocketStep => ({
    name,
    args: [fd, ADDRESS, address.length],
    prepare: (memory) => void putAddress(memory, address),
  })
  const toHere = dice.rarely(5) ? ([0, 0] as const) : ([ADDRESS, LENGTH] as const)
  const room = dice.of([0, 1, INET4_BYTES, ADDRESS_ROOM, ADDRESS_ROOM])
  const prepareRoom = (memory: WebAssembly.Memory): void => putRoom(memory, room)
  switch (dice.below(24)) {
    case 0:
    case 1:
    case 2:
      return {
        name: "socket",
        args: [dice.of(DOMAINS), dice.of(TYPES) | quick, dice.of(PROTOCOLS), RESULT],
      }
    case 3: {
      const type = dice.rarely(8) ? SocketType.DGRAM : SocketType.STREAM
      return { name: "socketpair", args: [Domain.UNIX, type | quick, 0, RESULT] }
    }
    case 4:
    case 5:
      return named("bind")
    case 6:
    case 7:
      return { name: "listen", args: [fd, dice.below(3)] }
    case 8:
    case 9:
    case 10:
      return named("connect")
    case 11:
    case 12:
      return { name: "accept4", args: [fd, ...toHere, quick, RESULT], prepare: prepareRoom }
    case 13:
      return {
        name: dice.of(["getsockname", "getpeername"]),
        args: [fd, ADDRESS, LENGTH],
        prepare: prepareRoom,
      }
    case 14: {
      const [level, option] = dice.of(OPTIONS)
      const bytes = dice.of([0, 3, 4, 8, 12, TIMEVAL_BYTES])
      return {
        name: "getsockopt",
        args: [fd, level, option, VALUE, LENGTH],
        prepare: (memory) => putRoom(memory, bytes),
      }
    }
    case 15: {
      const [level, option] = dice.of(OPTIONS)
      const value = dice.of(VALUES)
      const isLimit = option === SocketOption.RCVTIMEO || option === SocketOption.SNDTIMEO
      const bytes = isLimit ? LINGER_BYTES : dice.of([3, 4, LINGER_BYTES])
      return {
        name: "setsockopt",
        args: [fd, level, option, VALUE, bytes],
        prepare: (memory) =>
          new Int32Array(memory.buffer).set([...value, 0].slice(0, 2), VALUE / 4),
      }
    }
    case 16:
      return { name: "shutdown", args: [fd, dice.below(5)] }
    case 17:
    case 18:
    case 19:
      return sendStep(dice, fd, Math.min(dice.of(BYTES), most), from, address)
    default:
      return receiveStep(dice, fd, dice.of(BYTES), toHere, prepareRoom)
  }
}
function sendStep(
  dice: Rolls,
  fd: number,
  bytes: number,
  from: number,
  address: Uint8Array,
): SocketStep {
  const start = [fd, BUFFER, bytes, dice.of(SEND_FLAGS)] as const
  const prepare = (memory: WebAssembly.Memory): void => {
    fill(memory, bytes, from)
    putAddress(memory, address)
  }
  const to = [ADDRESS, address.length] as const
  switch (dice.below(4)) {
    case 0:
      return { name: "send", args: [...start, RESULT], prepare }
    case 1:
      return {
        name: "sendmsg",
        args: [...start, ...to, 0, dice.rarely(9) ? 1 : 0, RESULT],
        prepare,
      }
    default:
      return { name: "sendto", args: [...start, ...to, RESULT], prepare }
  }
}
function receiveStep(
  dice: Rolls,
  fd: number,
  bytes: number,
  toHere: readonly [number, number],
  prepare: (memory: WebAssembly.Memory) => void,
): SocketStep {
  const start = [fd, BUFFER, bytes, dice.of(RECEIVE_FLAGS)] as const
  switch (dice.below(4)) {
    case 0:
      return { name: "recv", args: [...start, RESULT] }
    case 1:
      return { name: "recvmsg", args: [...start, ...toHere, 0, 0, RESULT, FLAGS, COUNT], prepare }
    default:
      return { name: "recvfrom", args: [...start, ...toHere, RESULT, FLAGS], prepare }
  }
}
