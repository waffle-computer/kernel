/** The page's sockets with the core in TypeScript, see `tables.ts`. A call may look first and make its change then, because the caller has the lock. */
import type { SocketLook } from "../core/host-calls.ts"
import type { Ctl } from "../tables/events.ts"
import {
  type Domain,
  NetErrno,
  newAddress,
  newReceived,
  Option,
  type Shut,
  SocketType,
} from "../tables/sockets.ts"
import type { Epolls, Kernel, Sockets } from "../core.ts"
import { I, NONE, P, PIPE_BASE } from "../tables/layout.ts"
import { Socket as K } from "../tables/rows.ts"
import { addedTo } from "../core-install.ts"
import {
  type Arrived,
  type Here,
  MOST_NEWS,
  PAGE_DATAGRAM_BYTES,
  type PageSockets,
  type Server,
} from "./tables.ts"

/** The user that Linux names when it doesn't know one. */
const NOBODY = 65_534

export class SocketsInTypeScript implements PageSockets {
  readonly takesLock = false
  private readonly sockets: Sockets
  private readonly epolls: Epolls
  private epoll = -1

  constructor(
    private readonly kernel: Kernel,
    /** The process that has the descriptors. */
    private readonly slot: number,
    /** What a read moves at once. */
    private readonly buffer: Uint8Array<ArrayBuffer>,
  ) {
    const { sockets, epolls } = addedTo(kernel)
    this.sockets = sockets
    this.epolls = epolls
  }
  private file(fd: number): number {
    return this.kernel.file(this.slot, fd)
  }

  openNews(): number {
    return (this.epoll = this.epolls.create(this.slot, true))
  }
  watch(fd: number, how: Ctl, events: number): number {
    return this.epolls.control(this.slot, this.epoll, how, fd, events, fd, 0)
  }
  news(tell: (fd: number) => void): number | undefined {
    const { epoll, epolls, kernel, slot } = this
    if (!kernel.mutex.tryTake()) return undefined
    return epolls.wait(slot, epoll, MOST_NEWS, false, (_, _events, fd) => tell(fd), true)
  }

  open({ domain, type }: { domain: Domain; type: SocketType }, isListener: boolean): number {
    return this.sockets.open(this.slot, domain, type, isListener, true)
  }
  bind(fd: number, port: number): number {
    return this.sockets.bind(this.file(fd), { ...newAddress(), port }, false)
  }
  listen(fd: number, most: number): number {
    return this.sockets.listen(this.file(fd), most)
  }
  accept(fd: number): number {
    return this.sockets.accept(this.slot, this.file(fd), false, false, true)
  }
  dial(fd: number, to: Here, server: Server): number {
    if (!this.isListening(server)) return -NetErrno.CONNREFUSED
    return this.sockets.connect(this.slot, this.file(fd), { ...newAddress(), ...to }, false)
  }
  openGateway(fd: number): number {
    return this.sockets.openGateway(this.file(fd))
  }
  settle(fd: number, errno: number): number {
    return this.sockets.settle(this.file(fd), errno)
  }
  look(fd: number): SocketLook {
    const { kernel, sockets } = this
    const socket = sockets.socketOf(this.file(fd))
    const pid = sockets.get(socket, K.PeerPid)
    const slot = kernel.find(pid)
    const of = (field: P, otherwise: number): number =>
      slot === NONE ? otherwise : kernel.proc(slot, field)
    const to = sockets.get(socket, K.Out) - 1
    return {
      number: socket + 1,
      shut: sockets.get(socket, K.Shut),
      isGone: to < 0 || kernel.words[PIPE_BASE + to * I.WORDS + I.Readers] === 0,
      pid,
      uid: of(P.Uid, NOBODY),
      gid: of(P.Gid, NOBODY),
      image: sockets.get(socket, K.PeerImage),
      gateway: of(P.Gateway, 0),
      port: sockets.get(socket, K.Port),
      host: sockets.nameOf(socket).slice(),
    }
  }
  shutdown(fd: number, how: Shut): number {
    return this.sockets.shutdown(this.file(fd), how)
  }
  resets(fd: number): number {
    this.sockets.setOption(this.file(fd), Option.RESET, true)
    return 0
  }

  read(fd: number, most: number): Uint8Array<ArrayBuffer> | number {
    const into = this.buffer.subarray(0, most)
    const count = this.sockets.read(this.slot, this.file(fd), false, into, false)
    // In the same step, because the next read of any connection uses the same buffer.
    return count > 0 ? into.slice(0, count) : count
  }
  write(fd: number, from: Uint8Array): number {
    return this.sockets.write(this.slot, this.file(fd), true, from)
  }
  receive(fd: number, most: number): Arrived | number {
    const { kernel, sockets, slot } = this
    const into = this.buffer.subarray(0, Math.min(most, PAGE_DATAGRAM_BYTES))
    const from = newReceived()
    const count = sockets.receive(slot, this.file(fd), false, into, false, from)
    if (count < 0) return count
    const { domain, port, pid, length } = from
    const whose = kernel.find(pid)
    const gateway = whose === NONE ? 0 : kernel.proc(whose, P.Gateway)
    return { domain, port, bytes: into.slice(0, count), length, gateway }
  }
  send(fd: number, from: Uint8Array, to: Here): number {
    if (from.length > PAGE_DATAGRAM_BYTES) return -NetErrno.MSGSIZE
    return this.sockets.send(this.slot, this.file(fd), from, { ...newAddress(), ...to })
  }
  isSending(port: number): boolean {
    return this.sockets.atPort(port, SocketType.DGRAM) !== NONE
  }

  /**
   * Two servers of different families can have one port. The core in TypeScript knows only the port, and connects to the first
   * server that has it.
   */
  isListening({ port, number }: Server): boolean {
    return this.sockets.listeners().find((one) => one.port === port)?.number === number
  }
}
