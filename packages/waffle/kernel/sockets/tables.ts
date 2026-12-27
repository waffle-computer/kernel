/**
 * What the page does with its sockets in the tables of the kernel. Each core has its own class for that, and an object is for one
 * process of the page. A call answers a number from 0 on, `BLOCK` when it would have to wait, or a negative errno. `Outside` makes
 * them, and waits.
 */
import type { SocketLook } from "../core/host-calls.ts"
import type { Ctl, Domain, Shut, SocketType } from "../core.ts"
import type { Listening } from "./listening.ts"

/** One page datagram fits in the 8,192-byte stage. The page's DNS server needs at most 4,096 bytes. */
export { STAGE_BYTES as PAGE_DATAGRAM_BYTES } from "../core/area.ts"

/** So much news is told at once. */
export const MOST_NEWS = 64
/** Where a call goes on this computer, or comes from. */
export interface Here {
  readonly domain: Domain
  readonly port: number
}
/** A datagram, and who has sent it. */
export interface Arrived extends Here {
  readonly bytes: Uint8Array<ArrayBuffer>
  /** Original datagram size, even when only a prefix fits in bytes. */
  readonly length: number
  /** The number of the gateway that the connections of its sender go through, or 0. */
  readonly gateway: number
}
/** A server in here, as `listeningIn` finds it. Its number is never used again, so it tells it from one that has the port later. */
export type Server = Omit<Listening, "address">

export interface PageSockets {
  /** Whether each call takes the lock by itself. Otherwise the caller has it already, but for `news` and `isListening`. */
  readonly takesLock: boolean

  // News of all of them come to one `epoll`.

  openNews(): number
  watch(fd: number, how: Ctl, events: number): number
  /**
   * Says of which sockets there is news, and answers how many those were. The next news wakes the process, unless these were
   * `MOST_NEWS`. `undefined` when somebody else has the lock, and then nobody knows whether it was all.
   */
  news(tell: (fd: number) => void): number | undefined

  /** `accept` answers at once when `isListener`. A connection waits for room, and never in `read`. */
  open(kind: { domain: Domain; type: SocketType }, isListener: boolean): number
  bind(fd: number, port: number): number
  listen(fd: number, most: number): number
  accept(fd: number): number
  /** Connects to this server and to no other, also when another one has its port by then. */
  dial(fd: number, to: Here, server: Server): number
  openGateway(fd: number): number
  /** The connection that a gateway has accepted as `fd` is made, or `errno` says why not. */
  settle(fd: number, errno: number): number
  look(fd: number): SocketLook | number
  shutdown(fd: number, how: Shut): number
  /** Closing it is a reset from now on. */
  resets(fd: number): number

  /** What has come, at most so many bytes. Or 0 after the last ones. It never waits. */
  read(fd: number, most: number): Uint8Array<ArrayBuffer> | number
  /** How many of these bytes found room. */
  write(fd: number, from: Uint8Array): number
  /** The next datagram, limited by both the requested size and PAGE_DATAGRAM_BYTES. */
  receive(fd: number, most: number): Arrived | number
  /** Returns -EMSGSIZE above PAGE_DATAGRAM_BYTES without sending a prefix. */
  send(fd: number, from: Uint8Array, to: Here): number
  /** Whether a socket for datagrams has this port. */
  isSending(port: number): boolean

  /** Whether `dial` can reach this server. Without the lock the answer is only true for the moment. */
  isListening(server: Server): boolean
}
