/** What the page does with its sockets in Rust, see `tables.ts` in `sockets/`. What can't be made is an error. */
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
import { MAX_SOCKETS, Socket } from "../tables/rows.ts"
import { unlessTaken } from "../tables/lock.ts"
import { Domain, NetErrno, Option, type Shut, SocketState, SocketType } from "../tables/sockets.ts"
import type { SocketRows } from "../sockets/listening.ts"
import type { Arrived, Here, PageSockets, Server } from "../sockets/tables.ts"
import { MOST_NEWS, PAGE_DATAGRAM_BYTES } from "./area.ts"
import { EventsInRust } from "./events-in-rust.ts"
import type { SocketLook } from "./host-calls.ts"
import type { PageCalls, PageCore } from "./page.ts"
import { PipesInRust } from "./pipes-in-rust.ts"
import { Step } from "./shared-numbers.ts"

/** Behind the count that a call answers, in bytes: the flags of a datagram, how long its address is, and that address. */
const FLAGS = 4
const LENGTH = 8
const ADDRESS = 16
/** On, and no time at all. */
const RESET = Uint8Array.of(1, 0, 0, 0, 0, 0, 0, 0)

export class SocketsInRust implements PageSockets {
  readonly takesLock = true
  private readonly bytes: PipesInRust
  private readonly events: EventsInRust
  private epoll = -1

  constructor(
    private readonly core: PageCore,
    /** The process that has the descriptors. */
    private readonly slot: number,
    /** The same tables, for a look that needs no lock. */
    private readonly known: SocketRows,
  ) {
    this.bytes = new PipesInRust(core, slot)
    this.events = new EventsInRust(core, slot)
  }

  openNews(): number {
    return (this.epoll = this.sure(this.events.epoll()))
  }
  watch(fd: number, how: number, events: number): number {
    return this.sure(this.events.control(this.epoll, how, fd, events))
  }
  news(tell: (fd: number) => void): number | undefined {
    let sum = 0
    // The process is woken only after a call that has found nothing more.
    for (;;) {
      const told = unlessTaken(() => this.sure(this.events.wait(this.epoll, MOST_NEWS, tell)))
      if (!told) return undefined
      if (told.answer <= 0) return sum
      sum += told.answer
      if (sum >= MOST_NEWS) return sum
    }
  }

  open({ domain, type }: { domain: Domain; type: SocketType }, isListener: boolean): number {
    const ways = type | TypeFlag.CLOEXEC | (isListener ? TypeFlag.NONBLOCK : 0)
    return this.ask((net, answer) => net.socket(domain, ways, Protocol.ANY, answer))
  }
  bind(fd: number, port: number): number {
    const at = this.put(hereAt({ domain: Domain.INET4, port }))
    return this.make((net) => net.bind(fd, at, INET4_BYTES))
  }
  listen(fd: number, most: number): number {
    return this.make((net) => net.listen(fd, most))
  }
  accept(fd: number): number {
    return this.ask((net, answer) => net.accept4(fd, 0, 0, TypeFlag.CLOEXEC, answer))
  }
  dial(fd: number, to: Here, { number }: Pick<Server, "number">): number {
    return this.sure(this.core.needed.dial(this.slot, fd, hereAt(to), number))
  }
  openGateway(fd: number): number {
    return this.core.needed.openGateway(this.slot, fd)
  }
  settle(fd: number, errno: number): number {
    return this.core.needed.settle(this.slot, fd, errno)
  }
  look(fd: number): SocketLook | number {
    return this.core.needed.lookAtSocket(this.slot, fd)
  }
  shutdown(fd: number, how: Shut): number {
    return this.make((net) => net.shutdown(fd, how))
  }
  resets(fd: number): number {
    const at = this.put(RESET)
    const { SOCKET } = OptionLevel
    return this.make((net) => net.setsockopt(fd, SOCKET, SocketOption.LINGER, at, LINGER_BYTES))
  }

  // Bytes. The kernel hears which steps belong to one call, so what is wrong after the first one is there for the next call. Only a
  // Unix socket that is reset in the middle of a write says no more than that it is broken, as on Linux.

  read(fd: number, most: number): Uint8Array<ArrayBuffer> | number {
    return this.bytes.read(fd, most, Step.LATE) ?? this.core.sure(undefined)
  }
  write(fd: number, from: Uint8Array): number {
    return this.sure(this.bytes.write(fd, from))
  }

  // Datagrams. One call moves no more than the page's room has. That is enough for a name server, and nothing else here has any.

  receive(fd: number, most: number): Arrived | number {
    const look = this.look(fd)
    if (typeof look === "number") return look
    const { bytes, view, answer, data } = this.core
    const room = Math.min(most, PAGE_DATAGRAM_BYTES)
    // No program may know who has sent one, so that is a call of its own. Nobody else takes a datagram away here, so what comes is the
    // one that the look was about. If there was none, one may have come since.
    const isKnown = look.pid !== 0
    // MSG_TRUNC asks for the full length, including any bytes that did not fit.
    const flags = Message.DONTWAIT | Message.TRUNC | (isKnown ? 0 : Message.PEEK)
    const [from, addressBytes] = [answer + ADDRESS, answer + LENGTH]
    const length = this.ask((net) => {
      view.setUint32(addressBytes, INET6_BYTES, true)
      return net.recvfrom(fd, data, room, flags, from, addressBytes, answer, answer + FLAGS)
    })
    if (length < 0) return length
    if (!isKnown) return this.receive(fd, most)
    return {
      domain: bytes[from]!,
      port: view.getUint16(from + 1),
      bytes: bytes.slice(data, data + Math.min(length, room)),
      length,
      gateway: look.gateway,
    }
  }
  send(fd: number, from: Uint8Array, to: Here): number {
    if (from.length > PAGE_DATAGRAM_BYTES) return -NetErrno.MSGSIZE
    const { bytes, data, path } = this.core
    const address = hereAt(to)
    return this.ask((net, answer) => {
      bytes.set(address, path)
      bytes.set(from, data)
      return net.sendto(fd, data, from.length, Message.NOSIGNAL, path, address.length, answer)
    })
  }

  isSending(port: number): boolean {
    if (port === 0) return false
    const { known } = this
    for (let socket = 0; socket < MAX_SOCKETS; socket++) {
      if (
        known.get(socket, Socket.Port) !== port ||
        known.get(socket, Socket.Type) !== SocketType.DGRAM
      )
        continue
      if (
        known.get(socket, Socket.State) === SocketState.FREE ||
        known.get(socket, Socket.Domain) === Domain.UNIX
      )
        continue
      const hears = Option.HEARS_IPV4 | Option.HEARS_IPV6 | Option.HEARS_LOCAL
      if (known.get(socket, Socket.Options) & hears) return true
    }
    return false
  }

  isListening({ number }: Server): boolean {
    const { known } = this
    for (let socket = 0; socket < MAX_SOCKETS; socket++)
      if (
        known.get(socket, Socket.State) === SocketState.LISTENING &&
        known.get(socket, Socket.Port) !== 0 &&
        known.get(socket, Socket.Inode) === number
      )
        return true
    return false
  }

  // One call of a program

  /** Puts what a call takes where it can name it. */
  private put(what: Uint8Array): number {
    const { bytes, data } = this.core
    bytes.set(what, data)
    return data
  }
  private sure(answer: number | undefined): number {
    return this.core.sure(answer)
  }
  private make(call: (net: PageCalls["runtime_net"], answer: number) => number): number {
    const { core, slot } = this
    const errno = core.make(slot, ({ runtime_net }) => call(runtime_net, core.answer))
    return errno === undefined ? core.sure(errno) : negative(errno)
  }
  /** The same for a call that puts out a number. */
  private ask(call: (net: PageCalls["runtime_net"], answer: number) => number): number {
    const errno = this.make(call)
    return errno === 0 ? this.core.view.getInt32(this.core.answer, true) : errno
  }
}
/** What a program gets as an errno, as the page has it. */
const negative = (errno: number): number => (errno === 0 || errno === BLOCK ? errno : -errno)
/** An address of this computer, as programs write it: `127.0.0.1` or `::1`. */
function hereAt({ domain, port }: Here): Uint8Array {
  const address = new Uint8Array(domain === Domain.INET6 ? INET6_BYTES : INET4_BYTES)
  address.set([domain, port >> 8, port & 0xff])
  if (domain === Domain.INET4) address[3] = 127
  address[address.length - 1] = 1
  return address
}
