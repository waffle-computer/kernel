/**
 * What the page does with its sockets. Each call answers as `Sockets` does: a number from 0 on, `BLOCK` or a negative errno. And
 * `undefined` when TypeScript has to make it, with nothing changed.
 */
import { BLOCK } from "../abi/calls.ts"
import {
  INET4_BYTES,
  INET6_BYTES,
  LINGER_BYTES,
  Message,
  OptionLevel,
  Protocol,
  SocketOption,
  TypeFlag,
} from "../abi/socket-wire.ts"
import {
  Domain,
  NetErrno,
  type Shut,
  type SocketType,
} from "../core-ts/terminals/kernel/sockets.ts"
import type { SocketLook } from "./host-calls.ts"
import type { PageCalls, PageCore } from "./page.ts"
import { inPieces, joined } from "./pieces.ts"

/** Behind the count that a call answers, in bytes: the flags of a datagram, how long its address is, and that address. */
const FLAGS = 4
const LENGTH = 8
const ADDRESS = 16
/** On, and no time at all. */
const RESET = Uint8Array.of(1, 0, 0, 0, 0, 0, 0, 0)
/** Where a call goes on this computer, or comes from. */
export interface Here {
  readonly domain: Domain
  readonly port: number
}
/** A datagram, and who has sent it. */
export interface Arrived extends Here {
  readonly bytes: Uint8Array<ArrayBuffer>
  /** False when more was sent than there was room for. */
  readonly isWhole: boolean
  /** The number of the gateway that the connections of its sender go through, or 0. */
  readonly gateway: number
}

export class SocketsInRust {
  /**
   * The kernel says once that a connection was reset. When it says so to a call that has moved something already, that call answers
   * how much, and this is for the next one.
   */
  private readonly unsaid = new Map<number, number>()
  constructor(
    private readonly core: PageCore,
    /** The process that has the descriptors. */
    private readonly slot: number,
  ) {}

  /** `accept` answers at once when `isListener`. A connection waits for room, and never in `read`. */
  open(
    { domain, type }: { domain: Domain; type: SocketType },
    isListener: boolean,
  ): number | undefined {
    const ways = type | TypeFlag.CLOEXEC | (isListener ? TypeFlag.NONBLOCK : 0)
    return this.ask((net, answer) => net.socket(domain, ways, Protocol.ANY, answer))
  }
  bind(fd: number, port: number): number | undefined {
    const at = this.put(hereAt({ domain: Domain.INET4, port }))
    return this.make((net) => net.bind(fd, at, INET4_BYTES))
  }
  /** Gives a Unix socket the name of a file that has the number of the socket already, see `look`. */
  bindToFile(fd: number, name: Uint8Array, inode: number): number | undefined {
    return this.core.ask((core) => core.bindToFile(this.slot, fd, name, inode))
  }
  listen(fd: number, most: number): number | undefined {
    return this.make((net) => net.listen(fd, most))
  }
  accept(fd: number): number | undefined {
    return this.ask((net, answer) => net.accept4(fd, 0, 0, TypeFlag.CLOEXEC, answer))
  }
  /** Connects to the listener with the number `server`, and to no other that has its port. */
  dial(fd: number, to: Here, server: number): number | undefined {
    return this.core.ask((core) => core.dial(this.slot, fd, hereAt(to), server))
  }
  openGateway(fd: number): number | undefined {
    return this.core.ask((core) => core.openGateway(this.slot, fd))
  }
  /** The connection that a gateway has accepted as `fd` is made, or `errno` says why not. */
  settle(fd: number, errno: number): number | undefined {
    return this.core.ask((core) => core.settle(this.slot, fd, errno))
  }
  look(fd: number): SocketLook | number | undefined {
    return this.core.ask((core) => core.lookAtSocket(this.slot, fd))
  }
  shutdown(fd: number, how: Shut): number | undefined {
    return this.make((net) => net.shutdown(fd, how))
  }
  /** Closing it is a reset from now on. */
  resets(fd: number): number | undefined {
    const at = this.put(RESET)
    const { SOCKET } = OptionLevel
    return this.make((net) => net.setsockopt(fd, SOCKET, SocketOption.LINGER, at, LINGER_BYTES))
  }
  /** Whoever closes a descriptor says so here, because the next socket may get its number. */
  forget(fd: number): void {
    this.unsaid.delete(fd)
  }

  // Bytes

  /** What has come, at most so many bytes. Or 0 after the last ones. */
  read(fd: number, most: number): Uint8Array<ArrayBuffer> | number | undefined {
    const { bytes, data } = this.core
    const pieces: Uint8Array<ArrayBuffer>[] = []
    const count = this.move(fd, most, (_, asked) => {
      const count = this.ask((net, answer) => net.recv(fd, data, asked, Message.DONTWAIT, answer))
      if (count !== undefined && count > 0) pieces.push(bytes.slice(data, data + count))
      return count
    })
    return count !== undefined && count > 0 ? joined(pieces, count) : count
  }
  /** How many of these bytes found room. */
  write(fd: number, from: Uint8Array): number | undefined {
    const { bytes, data } = this.core
    return this.move(fd, from.length, (at, asked) => {
      // The page can have sent the buffer away. Then nothing is left of it, and `subarray` would throw.
      if (asked > 0) bytes.set(from.subarray(at, at + asked), data)
      return this.ask((net, answer) => net.send(fd, data, asked, Message.NOSIGNAL, answer))
    })
  }
  private move(
    fd: number,
    most: number,
    move: (at: number, asked: number) => number | undefined,
  ): number | undefined {
    const unsaid = this.unsaid.get(fd)
    if (unsaid !== undefined) {
      this.unsaid.delete(fd)
      return unsaid
    }
    return inPieces(most, (at, asked) => {
      const count = move(at, asked)
      if (at > 0 && count === -NetErrno.CONNRESET) this.unsaid.set(fd, count)
      return count
    })
  }

  // Datagrams

  /** The next one, with at most so many bytes, which have to fit into one piece. */
  receive(fd: number, most: number): Arrived | number | undefined {
    const look = this.look(fd)
    if (look === undefined || typeof look === "number") return look
    const { bytes, view, answer, data } = this.core
    // No program may know who has sent one, so that is a call of its own. Nobody else takes a datagram away here, so what comes is the
    // one that the look was about. If there was none, one may have come since.
    const isKnown = look.pid !== 0
    const flags = isKnown ? Message.DONTWAIT : Message.DONTWAIT | Message.PEEK
    const [from, length] = [answer + ADDRESS, answer + LENGTH]
    const count = this.ask((net) => {
      view.setUint32(length, INET6_BYTES, true)
      return net.recvfrom(fd, data, most, flags, from, length, answer, answer + FLAGS)
    })
    if (count === undefined || count < 0) return count
    if (!isKnown) return this.receive(fd, most)
    return {
      domain: bytes[from]!,
      port: view.getUint16(from + 1),
      bytes: bytes.slice(data, data + count),
      isWhole: (view.getUint32(answer + FLAGS, true) & Message.TRUNC) === 0,
      gateway: look.gateway,
    }
  }
  send(fd: number, from: Uint8Array, to: Here): number | undefined {
    const { bytes, data, path } = this.core
    const address = hereAt(to)
    return this.ask((net, answer) => {
      bytes.set(address, path)
      bytes.set(from, data)
      return net.sendto(fd, data, from.length, Message.NOSIGNAL, path, address.length, answer)
    })
  }

  // One call of a program

  /** Puts what a call takes where it can name it. */
  private put(what: Uint8Array): number {
    const { bytes, data } = this.core
    bytes.set(what, data)
    return data
  }
  private make(
    call: (net: PageCalls["runtime_net"], answer: number) => number,
  ): number | undefined {
    const { core, slot } = this
    return negative(core.make(slot, ({ runtime_net }) => call(runtime_net, core.answer)))
  }
  /** The same for a call that puts out a number. */
  private ask(call: (net: PageCalls["runtime_net"], answer: number) => number): number | undefined {
    const errno = this.make(call)
    return errno === 0 ? this.core.view.getInt32(this.core.answer, true) : errno
  }
}
/** What a program gets as an errno, as the page has it. */
const negative = (errno: number | undefined): number | undefined =>
  !errno || errno === BLOCK ? errno : -errno
/** An address of this computer, as programs write it: `127.0.0.1` or `::1`. */
function hereAt({ domain, port }: Here): Uint8Array {
  const address = new Uint8Array(domain === Domain.INET6 ? INET6_BYTES : INET4_BYTES)
  address.set([domain, port >> 8, port & 0xff])
  if (domain === Domain.INET4) address[3] = 127
  address[address.length - 1] = 1
  return address
}
