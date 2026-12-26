/**
 * Sockets between programs of this computer: Unix sockets, and TCP and UDP on localhost. A connected stream is two
 * pipes, so its bytes go through no code of its own.
 */
import { DNS_PORT } from "../../../../browser/net/net-constants.ts"
import { type FileType, type Kernel, Ready } from "../../combined/kernel/kernel.ts"
import { Access, Errno, F, FD_CLOEXEC, FILE_ACCESS, FileKind, I, NONE, P, PIPE_BASE, WANT_END } from "../../combined/kernel/layout.ts"
import { newFileFor } from "./epoll.ts"
import { Kind, NONBLOCK } from "./kinds.ts"
import { Datagram, DATAGRAM_PID_BIT, DATAGRAM_PORT_BIT, FIRST_FREE_PORT, LAST_PORT, LONGEST_DATAGRAM, MAX_SOCKETS, Network, NETWORK_BASE, Socket as K, SOCKET_BASE } from "./rows.ts"

export enum SocketState {
  FREE = 0,
  NEW = 1,
  LISTENING = 2,
  CONNECTED = 3,
  /** A `connect` that did not wait was refused, and the program has not heard of it from another `connect` yet. */
  REFUSED = 4,
  /** `shutdown` in that state: it can never be connected. */
  DEAD = 5,
  /** It has its pipes, and whoever holds the way to other computers has not said yet whether it is connected. */
  CONNECTING = 6,
}
export enum Domain {
  INET4 = 1,
  INET6 = 2,
  UNIX = 3,
}
export enum SocketType {
  STREAM = 1,
  DGRAM = 2,
}
export enum Shut {
  READ = 1,
  WRITE = 2,
  BOTH = 3,
}
/** WASI errno values that only sockets have. */
export enum NetErrno {
  ADDRINUSE = 3,
  ADDRNOTAVAIL = 4,
  AFNOSUPPORT = 5,
  ALREADY = 7,
  CONNABORTED = 13,
  CONNREFUSED = 14,
  CONNRESET = 15,
  DESTADDRREQ = 17,
  INPROGRESS = 26,
  ISCONN = 30,
  MSGSIZE = 35,
  NETUNREACH = 40,
  NOTCONN = 53,
  NOTSOCK = 57,
  OPNOTSUPP = 58,
  PROTONOSUPPORT = 66,
  PROTOTYPE = 67,
}
/** Where a call wants to go. */
export interface Address {
  domain: Domain
  port: number
  /** Whether it is this computer, by name or as a wildcard. */
  isLocal: boolean
  /** Whether it stands for every address of this computer. */
  isAny: boolean
  /** Without the port, as it was given: 4 or 16 bytes. */
  host: Uint8Array
  /** Of a Unix socket. */
  name: Uint8Array
  /** For a name in the file system: the number of its file, and the socket plus one that the file names. */
  inode: number
  named: number
}
export const newAddress = (): Address => ({ domain: Domain.INET4, port: 0, isLocal: true, isAny: false, host: new Uint8Array(0), name: new Uint8Array(0), inode: 0, named: 0 })
/** What a socket remembers for its program. The first ones change nothing. */
export enum Option {
  REUSEADDR = 1,
  KEEPALIVE = 2,
  NODELAY = 4,
  V6ONLY = 8,
  BROADCAST = 16,
  /** `SO_LINGER` without any time: closing it is a reset. */
  RESET = 32,
  /** It was bound to every address. */
  ANY = 1 << 8,
  /** Its connection to another computer is made, and no `connect` has said so yet. */
  FRESH = 1 << 9,
  /** A listener for connections to other computers. */
  GATEWAY = 1 << 10,
  /** Who finds it by its port or its name: those who speak IPv4 and IPv6, and those on this computer who know a name. */
  HEARS_IPV4 = 1 << 11,
  HEARS_IPV6 = 1 << 12,
  HEARS_LOCAL = 1 << 13,
  /** It talks to its peer by IPv4. */
  PEER_IPV4 = 1 << 14,
}
const HEARD: Readonly<Record<Domain, number>> = {
  [Domain.INET4]: Option.HEARS_IPV4,
  [Domain.INET6]: Option.HEARS_IPV4 | Option.HEARS_IPV6,
  [Domain.UNIX]: Option.HEARS_LOCAL,
}
const ANYBODY = Option.HEARS_IPV4 | Option.HEARS_IPV6 | Option.HEARS_LOCAL
/** What the socket of a new connection doesn't get from its listener. Its name is the listener's, so nobody finds it by that. */
const OF_LISTENER = Option.ANY | Option.GATEWAY | Option.HEARS_LOCAL
const READ_WRITE = (Access.Read | Access.Write) << FILE_ACCESS
const RECORD_BYTES = Datagram.WORDS * 4
const EVEN = 3
export const LONGEST_NAME = 108

const rowOf = (socket: number): number => SOCKET_BASE + socket * K.WORDS
const isInternet = (domain: number): boolean => domain !== (Domain.UNIX as number)
/** Whether whoever uses this address speaks IPv4. A socket for IPv6 can have one too: `::ffff:127.0.0.1`. */
const isIpv4 = ({ domain, host }: Address): boolean => domain === Domain.INET4 || (domain === Domain.INET6 && host[10] === 0xff && host[11] === 0xff && host.subarray(0, 10).every((byte) => byte === 0))
const withBit = (options: number, bit: Option, on: boolean): number => (on ? options | bit : options & ~bit)
/** Which sockets hear whoever uses this address. */
function heardBy(address: Address): Option {
  if (!isInternet(address.domain)) return Option.HEARS_LOCAL
  return isIpv4(address) ? Option.HEARS_IPV4 : Option.HEARS_IPV6
}
/** The bits of a socket that gets this address. `::` is for both families, and any other one leaves its own. */
function bitsAt(options: number, address: Address): number {
  if (!isInternet(address.domain) || (address.isAny && !isIpv4(address))) return withBit(options, Option.ANY, address.isAny)
  const other = isIpv4(address) ? Option.HEARS_IPV6 : Option.HEARS_IPV4
  return withBit(options & ~other, Option.ANY, address.isAny)
}
export interface Received {
  /** Of the whole datagram. */
  length: number
  domain: Domain
  port: number
  /** Who sent it. A program is not told. */
  pid: number
}

export const newReceived = (): Received => ({ length: 0, domain: Domain.INET4, port: 0, pid: 0 })

export class Sockets implements FileType {
  private readonly to = newAddress()
  constructor(readonly kernel: Kernel) {
    kernel.types[Kind.SOCKET] = this
  }

  // Rows

  get(socket: number, word: K): number {
    return this.kernel.words[rowOf(socket) + word]!
  }
  private put(socket: number, word: K, value: number): void {
    this.kernel.set(rowOf(socket) + word, value)
  }
  socketOf(file: number): number {
    return this.kernel.fileWord(file, F.Target)
  }
  private create(domain: Domain, type: SocketType): number {
    const { words } = this.kernel
    for (let socket = 0; socket < MAX_SOCKETS; socket++) {
      const row = rowOf(socket)
      if (words[row]) continue
      words.fill(0, row + 1, row + K.WORDS)
      words[row + K.Domain] = domain
      words[row + K.Type] = type
      words[row + K.Options] = HEARD[domain]
      this.kernel.set(row, SocketState.NEW)
      if (type === SocketType.STREAM) return socket
      const pipe = this.kernel.newPipe()
      if (pipe === NONE) return NONE
      this.put(socket, K.In, pipe + 1)
      return socket
    }
    return NONE
  }
  private fileFor(slot: number, socket: number, nonblock: boolean, cloexec: boolean): number {
    if (socket === NONE) {
      this.kernel.undoAll()
      return -Errno.NFILE
    }
    return newFileFor(this.kernel, slot, Kind.SOCKET, socket, READ_WRITE | (nonblock ? NONBLOCK : 0), cloexec ? FD_CLOEXEC : 0)
  }
  open(slot: number, domain: Domain, type: SocketType, nonblock: boolean, cloexec: boolean): number {
    return this.kernel.update(() => this.fileFor(slot, this.create(domain, type), nonblock, cloexec))
  }
  pair(slot: number, nonblock: boolean, cloexec: boolean): readonly [number, number] | number {
    return this.kernel.update(() => {
      const [one, other] = [this.create(Domain.UNIX, SocketType.STREAM), this.create(Domain.UNIX, SocketType.STREAM)]
      if (one === NONE || other === NONE || !this.join(one, other, slot, slot)) {
        this.kernel.undoAll()
        return -Errno.NFILE
      }
      const first = this.fileFor(slot, one, nonblock, cloexec)
      const second = first < 0 ? first : this.fileFor(slot, other, nonblock, cloexec)
      return second < 0 ? second : [first, second]
    })
  }
  /** Two pipes between two sockets. */
  private join(one: number, other: number, oneSlot: number, otherSlot: number): boolean {
    const { kernel } = this
    const [there, back] = [kernel.newPipe(), kernel.newPipe()]
    if (there === NONE || back === NONE) return false
    this.put(one, K.Peer, other + 1)
    this.put(other, K.Peer, one + 1)
    for (const [socket, from, to, peer] of [[one, back, there, otherSlot], [other, there, back, oneSlot]] as const) {
      this.put(socket, K.In, from + 1)
      this.put(socket, K.Out, to + 1)
      const home = peer === NONE ? NONE : kernel.homeOf(peer)
      this.put(socket, K.PeerPid, home === NONE ? 0 : kernel.proc(home, P.Pid))
      this.put(socket, K.PeerImage, home === NONE ? 0 : kernel.proc(home, P.Executed))
      this.put(socket, K.State, SocketState.CONNECTED)
    }
    return true
  }
  closed(file: number): void {
    const socket = this.socketOf(file)
    const { kernel } = this
    for (let waiting = this.get(socket, K.First); waiting; ) {
      const next = this.get(waiting - 1, K.Next)
      this.end(waiting - 1, true)
      waiting = next
    }
    kernel.wakeWaiters(rowOf(socket) + K.Wait)
    this.end(socket, false)
  }
  /** What the other side of a connection sees when this one is closed. */
  private leave(socket: number, isReset: boolean): void {
    const other = this.get(socket, K.Peer) - 1
    if (other < 0) return
    this.put(other, K.Peer, 0)
    if (this.get(other, K.State) === SocketState.CONNECTING) return this.fail(other, NetErrno.CONNRESET)
    const [mine, theirs] = [this.get(socket, K.Shut), this.get(other, K.Shut)]
    const isLost = isReset || this.kernel.held(this.get(socket, K.In) - 1) > 0 || (this.get(socket, K.Options) & Option.RESET) !== 0
    if (this.get(socket, K.Domain) === Domain.UNIX) {
      this.put(other, K.Shut, Shut.BOTH)
      if (isLost) this.put(other, K.Error, NetErrno.CONNRESET)
      return
    }
    // One that both sides have ended is over, and nothing can go wrong with it any more.
    if (!isLost || (mine & theirs & Shut.WRITE) !== 0) return
    this.put(other, K.Shut, Shut.BOTH)
    this.put(other, K.Error, mine & Shut.WRITE ? Errno.PIPE : NetErrno.CONNRESET)
  }
  private end(socket: number, isReset: boolean): void {
    this.leave(socket, isReset)
    this.closeEnds(socket)
    if (this.get(socket, K.State) === SocketState.LISTENING) this.tellListeners(socket)
    this.put(socket, K.State, SocketState.FREE)
  }
  private closeEnds(socket: number): void {
    const pipe = this.get(socket, K.In)
    if (pipe) this.kernel.closeEnd(pipe - 1, FileKind.PipeRead)
    // Nobody else has the other end of a datagram socket's pipe.
    if (pipe && this.get(socket, K.Type) === SocketType.DGRAM) this.kernel.closeEnd(pipe - 1, FileKind.PipeWrite)
    if (this.get(socket, K.Out)) this.kernel.closeEnd(this.get(socket, K.Out) - 1, FileKind.PipeWrite)
  }
  countEnds(readers: Int32Array, writers: Int32Array): void {
    for (let socket = 0; socket < MAX_SOCKETS; socket++) {
      if (!this.get(socket, K.State)) continue
      const [from, to] = [this.get(socket, K.In), this.get(socket, K.Out)]
      if (from) readers[from - 1]!++
      if (from && this.get(socket, K.Type) === SocketType.DGRAM) writers[from - 1]!++
      if (to) writers[to - 1]!++
    }
  }

  // Names

  /** The socket that has this name or port, in a state that can be talked to. With `heard` it has to have one of these bits. */
  private find(address: Address, type: SocketType, heard = ANYBODY): number {
    const { words } = this.kernel
    if (address.inode) return address.named && this.get(address.named - 1, K.Inode) === address.inode ? address.named - 1 : NONE
    for (let socket = 0; socket < MAX_SOCKETS; socket++) {
      const row = rowOf(socket)
      if (!words[row] || words[row + K.Type] !== type || isInternet(words[row + K.Domain]!) !== isInternet(address.domain)) continue
      if (!(words[row + K.Options]! & heard)) continue
      if (type === SocketType.STREAM && (words[row] === SocketState.CONNECTED || words[row] === SocketState.CONNECTING)) continue
      if (isInternet(address.domain) ? words[row + K.Port] === address.port && address.port !== 0 : this.hasName(row, address.name)) return socket
    }
    return NONE
  }
  /** The socket that has this port, or `NONE`. */
  atPort(port: number, type: SocketType, heard?: Option): number {
    this.to.port = port
    return this.find(this.to, type, heard)
  }
  private hasName(row: number, name: Uint8Array): boolean {
    const { words, bytes } = this.kernel
    if (words[row + K.Inode] || words[row + K.NameLength] !== name.length || name.length === 0) return false
    const at = (row + K.Name) * 4
    return name.every((byte, i) => bytes[at + i] === byte)
  }
  nameOf(socket: number): Uint8Array {
    const at = (rowOf(socket) + K.Name) * 4
    return this.kernel.bytes.subarray(at, at + this.get(socket, K.NameLength))
  }
  private setName(socket: number, name: Uint8Array): void {
    this.kernel.bytes.set(name.subarray(0, LONGEST_NAME), (rowOf(socket) + K.Name) * 4)
    this.put(socket, K.NameLength, Math.min(name.length, LONGEST_NAME))
  }
  private freePort(type: SocketType): number {
    const next = NETWORK_BASE + Network.NextPort
    let port = this.kernel.words[next] || FIRST_FREE_PORT
    for (let tries = FIRST_FREE_PORT; tries <= LAST_PORT; tries++) {
      const found = port
      port = found < LAST_PORT ? found + 1 : FIRST_FREE_PORT
      if (this.atPort(found, type) !== NONE) continue
      this.kernel.set(next, port)
      return found
    }
    return 0
  }
  /** Part of a change that has also made the file of a name in the file system. `isProgram` is false for the kernel's own servers. */
  bindWithin(socket: number, address: Address, isProgram = true): number {
    if (this.get(socket, K.Port) || this.get(socket, K.NameLength)) return -Errno.INVAL
    if (isInternet(address.domain) !== isInternet(this.get(socket, K.Domain))) return -NetErrno.AFNOSUPPORT
    // As on Linux for a user who isn't root.
    if (isProgram && address.isLocal && address.port === DNS_PORT) return -Errno.ACCES
    const type: SocketType = this.get(socket, K.Type)
    const isTaken = address.port !== 0 || address.name.length > 0 ? this.find(address, type) !== NONE : false
    if (isTaken) return -NetErrno.ADDRINUSE
    if (!isInternet(address.domain)) {
      this.setName(socket, address.name)
      this.put(socket, K.Inode, address.inode)
      return 0
    }
    if (!address.isLocal) return -NetErrno.ADDRNOTAVAIL
    this.put(socket, K.Port, address.port || this.freePort(type))
    this.put(socket, K.Options, bitsAt(this.get(socket, K.Options), address))
    return 0
  }
  bind(file: number, address: Address, isProgram = true): number {
    return this.kernel.update(() => this.bindWithin(this.socketOf(file), address, isProgram))
  }
  setOption(file: number, option: Option, on: boolean): void {
    this.kernel.update(() => {
      const socket = this.socketOf(file)
      const options = withBit(this.get(socket, K.Options), option, on)
      this.put(socket, K.Options, option === Option.V6ONLY ? withBit(options, Option.HEARS_IPV4, !on) : options)
    })
  }
  setLimit(file: number, limit: K.ReceiveLimit | K.SendLimit, ms: number): void {
    this.kernel.update(() => this.put(this.socketOf(file), limit, ms))
  }
  listen(file: number, backlog: number): number {
    return this.kernel.update(() => {
      const socket = this.socketOf(file)
      if (this.get(socket, K.Type) !== SocketType.STREAM) return -NetErrno.OPNOTSUPP
      const state: SocketState = this.get(socket, K.State)
      if (state !== SocketState.NEW && state !== SocketState.LISTENING) return -Errno.INVAL
      if (isInternet(this.get(socket, K.Domain))) {
        if (!this.get(socket, K.Port)) this.put(socket, K.Port, this.freePort(SocketType.STREAM))
      } else if (!this.get(socket, K.NameLength)) return -NetErrno.DESTADDRREQ
      this.put(socket, K.Backlog, Math.max(1, Math.min(backlog, MAX_SOCKETS)))
      if (state === SocketState.NEW) this.startListening(socket)
      return 0
    })
  }
  private startListening(socket: number): number {
    const number = this.kernel.words[NETWORK_BASE + Network.Number]! + 1
    this.kernel.set(NETWORK_BASE + Network.Number, number)
    if (isInternet(this.get(socket, K.Domain))) this.put(socket, K.Inode, number)
    this.put(socket, K.State, SocketState.LISTENING)
    this.tellListeners(socket)
    return number
  }
  private tellListeners(socket: number): void {
    if (this.get(socket, K.Port)) this.kernel.wakes.push(NETWORK_BASE + Network.Listeners)
  }
  /** The ports of the servers here, each with the number of its listener. */
  listeners(): { port: number; number: number }[] {
    const all = Array.from({ length: MAX_SOCKETS }, (_, socket) => socket)
    return all.filter((socket) => this.get(socket, K.State) === SocketState.LISTENING && this.get(socket, K.Port) !== 0).map((socket) => ({ port: this.get(socket, K.Port), number: this.get(socket, K.Inode) }))
  }

  // Other computers. What leaves this one goes through a socket that somebody holds who can reach them.

  /** `file` takes the connections to other computers from here on, of every process that has the number this answers. */
  openGateway(file: number): number {
    return this.kernel.update(() => {
      const socket = this.socketOf(file)
      // If whoever holds it ends, all its connections are lost.
      this.put(socket, K.Options, Option.GATEWAY | Option.RESET)
      this.put(socket, K.Backlog, MAX_SOCKETS)
      return this.startListening(socket)
    })
  }
  private gatewayOf(slot: number): number {
    // The row of a thread doesn't have it.
    const number = this.kernel.proc(this.kernel.homeOf(slot), P.Gateway)
    if (number === 0) return NONE
    for (let socket = 0; socket < MAX_SOCKETS; socket++)
      if (this.get(socket, K.Inode) === number && this.get(socket, K.State) === SocketState.LISTENING && this.get(socket, K.Options) & Option.GATEWAY) return socket
    return NONE
  }
  /** The connection that a gateway has accepted as `file` is there, or `errno` says why not. */
  settle(file: number, errno: number): number {
    return this.kernel.update(() => {
      const child = this.socketOf(file)
      const socket = this.get(child, K.Peer) - 1
      if (socket < 0) return -NetErrno.CONNRESET
      if (errno !== 0) {
        this.put(child, K.Peer, 0)
        this.put(socket, K.Peer, 0)
        this.fail(socket, errno)
        return 0
      }
      this.put(socket, K.State, SocketState.CONNECTED)
      this.put(socket, K.Options, this.get(socket, K.Options) | Option.FRESH)
      this.wakeAll(socket)
      return 0
    })
  }
  private fail(socket: number, errno: number): void {
    this.put(socket, K.State, SocketState.REFUSED)
    this.put(socket, K.Shut, Shut.BOTH)
    this.put(socket, K.Error, errno)
    this.wakeAll(socket)
  }
  private wakeAll(socket: number): void {
    this.kernel.wakeWaiters(rowOf(socket) + K.Wait)
    // Whoever polls a socket with pipes is here, also to wait for room.
    const from = this.get(socket, K.In) - 1
    if (from >= 0) this.kernel.wakeWaiters(PIPE_BASE + from * I.WORDS + I.ReadWait)
  }

  // Connections

  /** On one computer a connection is there at once, and the other side learns of it when it accepts. To another one it takes until `settle`. */
  connect(slot: number, file: number, address: Address, nonblock: boolean): number {
    const { kernel } = this
    return kernel.update(() => {
      const socket = this.socketOf(file)
      const type: SocketType = this.get(socket, K.Type)
      if (isInternet(address.domain) !== isInternet(this.get(socket, K.Domain))) return -NetErrno.AFNOSUPPORT
      if (type === SocketType.DGRAM && !address.isLocal) return -NetErrno.NETUNREACH
      if (type === SocketType.DGRAM) {
        this.havePort(socket, type, address.port)
        this.talkTo(socket, address)
        return 0
      }
      const state: SocketState = this.get(socket, K.State)
      if (state === SocketState.CONNECTING) return nonblock ? -NetErrno.ALREADY : kernel.waitOn(slot, rowOf(socket) + K.Wait)
      if (state === SocketState.CONNECTED) return this.hearOfConnection(socket)
      if (state === SocketState.REFUSED) return this.hearOfRefusal(file, socket)
      if (state !== SocketState.NEW) return -Errno.INVAL
      const isOut = !address.isLocal
      const listener = isOut ? this.gatewayOf(slot) : this.find(address, type, heardBy(address))
      if (isOut && listener === NONE) return -NetErrno.NETUNREACH
      if (listener === NONE || this.get(listener, K.State) !== SocketState.LISTENING) return this.refuse(socket, nonblock)
      const list = rowOf(listener) + K.Wait
      if (this.get(listener, K.Queued) >= this.get(listener, K.Backlog)) return nonblock ? -Errno.AGAIN : kernel.waitOn(slot, list)
      const child = this.create(this.get(isOut ? socket : listener, K.Domain), type)
      if (child === NONE || !this.join(socket, child, slot, NONE)) {
        kernel.undoAll()
        return -Errno.NFILE
      }
      if (isInternet(address.domain)) this.havePort(socket, type, address.port)
      for (const field of [K.Port, K.ReceiveLimit, K.SendLimit]) this.put(child, field, this.get(listener, field))
      this.put(child, K.Options, withBit(this.get(listener, K.Options) & ~OF_LISTENER, Option.PEER_IPV4, isIpv4(address)))
      this.put(child, K.PeerPort, this.get(socket, K.Port))
      this.talkTo(socket, address)
      this.setName(child, isOut ? address.host : this.nameOf(listener))
      this.enqueue(listener, child)
      kernel.wakeWaiters(list)
      // Lasting watches were on the lists of a socket without pipes.
      if (kernel.fileWord(file, F.Watches)) kernel.onMoved!(file)
      if (!isOut) return 0
      this.put(child, K.Port, address.port)
      this.setName(socket, address.host)
      this.put(socket, K.State, SocketState.CONNECTING)
      return nonblock ? -NetErrno.INPROGRESS : kernel.waitOn(slot, rowOf(socket) + K.Wait)
    })
  }
  private talkTo(socket: number, address: Address): void {
    this.put(socket, K.PeerPort, address.port)
    this.put(socket, K.Options, withBit(this.get(socket, K.Options), Option.PEER_IPV4, isIpv4(address)))
  }
  /** The first `connect` that finds the connection made has made it, as on Linux. */
  private hearOfConnection(socket: number): number {
    const options = this.get(socket, K.Options)
    if (!(options & Option.FRESH)) return -NetErrno.ISCONN
    this.put(socket, K.Options, options & ~Option.FRESH)
    return 0
  }
  /** As on Linux, where the answer comes only after a `connect` that does not wait has returned. */
  private refuse(socket: number, nonblock: boolean): number {
    if (!nonblock || !isInternet(this.get(socket, K.Domain))) return -NetErrno.CONNREFUSED
    this.fail(socket, NetErrno.CONNREFUSED)
    return -NetErrno.INPROGRESS
  }
  private hearOfRefusal(file: number, socket: number): number {
    const error = this.get(socket, K.Error) || NetErrno.CONNABORTED
    const [from, to] = [this.get(socket, K.In) - 1, this.get(socket, K.Out) - 1]
    for (const field of [K.Error, K.Shut, K.In, K.Out, K.PeerPort, K.NameLength]) this.put(socket, field, 0)
    this.put(socket, K.State, SocketState.NEW)
    if (this.kernel.fileWord(file, F.Watches)) this.kernel.onMoved!(file)
    if (from >= 0) this.kernel.closeEnd(from, FileKind.PipeRead)
    if (to >= 0) this.kernel.closeEnd(to, FileKind.PipeWrite)
    return -error
  }
  /** One of its own, if it is about to talk to somebody. */
  private havePort(socket: number, type: SocketType, peer: number): void {
    if (peer && !this.get(socket, K.Port)) this.put(socket, K.Port, this.freePort(type))
  }
  private enqueue(listener: number, child: number): void {
    const last = this.get(listener, K.Last)
    if (last) this.put(last - 1, K.Next, child + 1)
    else this.put(listener, K.First, child + 1)
    this.put(listener, K.Last, child + 1)
    this.put(listener, K.Queued, this.get(listener, K.Queued) + 1)
  }
  accept(slot: number, file: number, wait: boolean, nonblock: boolean, cloexec: boolean): number {
    const { kernel } = this
    return kernel.update(() => {
      const listener = this.socketOf(file)
      if (this.get(listener, K.State) !== SocketState.LISTENING) return this.get(listener, K.Type) === SocketType.DGRAM ? -NetErrno.OPNOTSUPP : -Errno.INVAL
      const first = this.get(listener, K.First)
      const list = rowOf(listener) + K.Wait
      if (!first) return wait ? kernel.waitOn(slot, list) : -Errno.AGAIN
      const next = this.get(first - 1, K.Next)
      const wasFull = this.get(listener, K.Queued) >= this.get(listener, K.Backlog)
      this.put(listener, K.First, next)
      if (!next) this.put(listener, K.Last, 0)
      this.put(listener, K.Queued, this.get(listener, K.Queued) - 1)
      const fd = this.fileFor(kernel.homeOf(slot), first - 1, nonblock, cloexec)
      if (fd >= 0 && wasFull) kernel.wakeWaiters(list)
      return fd
    })
  }
  shutdown(file: number, how: number): number {
    return this.kernel.update(() => {
      const socket = this.socketOf(file)
      const isStream = this.get(socket, K.Type) === SocketType.STREAM
      if (this.get(socket, K.State) === SocketState.REFUSED) this.put(socket, K.State, SocketState.DEAD)
      if (isStream ? this.get(socket, K.State) !== SocketState.CONNECTED : !this.get(socket, K.PeerPort)) return -NetErrno.NOTCONN
      const out = this.get(socket, K.Out)
      this.put(socket, K.Shut, this.get(socket, K.Shut) | how)
      if (how & Shut.READ) this.kernel.wakeWaiters(PIPE_BASE + (this.get(socket, K.In) - 1) * I.WORDS + I.ReadWait)
      if (!(how & Shut.WRITE) || !out) return 0
      this.put(socket, K.Out, 0)
      this.kernel.closeEnd(out - 1, FileKind.PipeWrite)
      return 0
    })
  }
  /** The error of an earlier call, once. */
  takeError(socket: number): number {
    return this.kernel.update(() => this.take(socket))
  }
  private take(socket: number): number {
    const error = this.get(socket, K.Error)
    if (error) this.put(socket, K.Error, 0)
    return error
  }

  // Bytes

  read(slot: number, file: number, wait: boolean, into: Uint8Array, peek: boolean): number {
    const socket = this.socketOf(file)
    if (this.get(socket, K.Type) === SocketType.DGRAM) return this.receive(slot, file, wait, into, peek, unasked)
    const { kernel } = this
    return kernel.update(() => {
      const from = this.get(socket, K.In) - 1
      // What has come is there to be read, whatever happened afterwards.
      const held = from < 0 ? 0 : Math.min(kernel.held(from), into.length)
      if (held > 0 && peek) this.copyOut(from, kernel.words[PIPE_BASE + from * I.WORDS + I.Tail]!, into.subarray(0, held))
      if (held > 0) return peek ? held : kernel.fromPipe(slot, from, !wait, into)
      // Whoever has seen the end of the stream already does not hear of a reset that came later.
      const error = this.get(socket, K.Error)
      if (error && error !== (Errno.PIPE as number)) return -this.take(socket)
      if (this.get(socket, K.Shut) & Shut.READ) return 0
      return from < 0 ? -NetErrno.NOTCONN : kernel.fromPipe(slot, from, !wait, into)
    })
  }
  write(slot: number, file: number, wait: boolean, from: Uint8Array): number {
    const socket = this.socketOf(file)
    if (this.get(socket, K.Type) === SocketType.DGRAM) return this.send(slot, file, from, undefined)
    const { kernel } = this
    return kernel.update(() => {
      if (this.get(socket, K.State) === SocketState.CONNECTING) return wait ? kernel.waitOn(slot, rowOf(socket) + K.Wait) : -Errno.AGAIN
      const isUnix = this.get(socket, K.Domain) === Domain.UNIX
      if (!isUnix && this.get(socket, K.Error)) return -this.take(socket)
      const to = this.get(socket, K.Out) - 1
      if (to < 0) return isUnix && this.get(socket, K.State) !== SocketState.CONNECTED ? -NetErrno.NOTCONN : -Errno.PIPE
      if (this.get(socket, K.Shut) & Shut.WRITE) return -Errno.PIPE
      if (kernel.words[PIPE_BASE + to * I.WORDS + I.Readers] === 0) return this.toNobody(socket, from.length)
      return kernel.intoPipe(slot, to, !wait, from)
    })
  }
  /** The other side is closed. As with TCP anywhere, the first bytes are lost, and only the answer to them says so. */
  private toNobody(socket: number, length: number): number {
    if (length === 0) return 0
    this.put(socket, K.Shut, Shut.BOTH)
    this.put(socket, K.Error, Errno.PIPE)
    this.kernel.wakeWaiters(PIPE_BASE + (this.get(socket, K.In) - 1) * I.WORDS + I.ReadWait)
    return length
  }
  /** One datagram. If there is no room where it goes, it is lost, as anywhere. */
  send(slot: number, file: number, from: Uint8Array, address: Address | undefined): number {
    if (from.length > LONGEST_DATAGRAM) return -NetErrno.MSGSIZE
    const { kernel } = this
    return kernel.update(() => {
      const socket = this.socketOf(file)
      const error = this.take(socket)
      if (error) return -error
      const port = address ? address.port : this.get(socket, K.PeerPort)
      if (!port) return -NetErrno.DESTADDRREQ
      if (address && !address.isLocal) return -NetErrno.NETUNREACH
      this.havePort(socket, SocketType.DGRAM, port)
      const byIpv4 = address ? isIpv4(address) : (this.get(socket, K.Options) & Option.PEER_IPV4) !== 0
      const target = this.atPort(port, SocketType.DGRAM, byIpv4 ? Option.HEARS_IPV4 : Option.HEARS_IPV6)
      if (target === NONE) {
        if (port === this.get(socket, K.PeerPort)) this.put(socket, K.Error, NetErrno.CONNREFUSED)
        return from.length
      }
      const only = this.get(target, K.PeerPort)
      if (!only || only === this.get(socket, K.Port)) this.record(target, socket, kernel.proc(kernel.homeOf(slot), P.Pid), from, byIpv4)
      return from.length
    })
  }
  private record(target: number, source: number, pid: number, from: Uint8Array, byIpv4: boolean): void {
    const { kernel } = this
    const { words } = kernel
    const pipe = this.get(target, K.In) - 1
    const row = PIPE_BASE + pipe * I.WORDS
    const bytes = RECORD_BYTES + ((from.length + EVEN) & ~EVEN)
    const held = kernel.held(pipe)
    if (words[row + I.Bytes]! - held < bytes) kernel.grow(pipe)
    // One that finds no room is lost, as on every network.
    if (words[row + I.Bytes]! - held < bytes) return
    const head = words[row + I.Head]!
    record[Datagram.Length] = from.length | (this.get(source, K.Port) << DATAGRAM_PORT_BIT)
    record[Datagram.Domain] = (byIpv4 ? Domain.INET4 : Domain.INET6) | (pid << DATAGRAM_PID_BIT)
    this.copyIn(pipe, head, new Uint8Array(record.buffer))
    this.copyIn(pipe, (head + RECORD_BYTES) | 0, from)
    kernel.set(row + I.Head, (head + bytes) | 0)
    kernel.wakeWaiters(row + I.ReadWait)
  }
  /** Answers how many bytes were copied. */
  receive(slot: number, file: number, wait: boolean, into: Uint8Array, peek: boolean, out: Received): number {
    const { kernel } = this
    return kernel.update(() => {
      const socket = this.socketOf(file)
      const error = this.take(socket)
      if (error) return -error
      const pipe = this.get(socket, K.In) - 1
      const row = PIPE_BASE + pipe * I.WORDS
      if (kernel.held(pipe) === 0) {
        if (this.get(socket, K.Shut) & Shut.READ) return 0
        return wait ? kernel.waitOn(slot, row + I.ReadWait) : -Errno.AGAIN
      }
      const tail = kernel.words[row + I.Tail]!
      this.copyOut(pipe, tail, new Uint8Array(record.buffer))
      const [first, second] = record as unknown as readonly [number, number]
      const length = first & ((1 << DATAGRAM_PORT_BIT) - 1)
      const count = Math.min(length, into.length)
      this.copyOut(pipe, (tail + RECORD_BYTES) | 0, into.subarray(0, count))
      out.length = length
      out.domain = second & ((1 << DATAGRAM_PID_BIT) - 1)
      out.port = first >>> DATAGRAM_PORT_BIT
      out.pid = second >>> DATAGRAM_PID_BIT
      if (!peek) kernel.set(row + I.Tail, (tail + RECORD_BYTES + ((length + EVEN) & ~EVEN)) | 0)
      return count
    })
  }
  private copyIn(pipe: number, at: number, from: Uint8Array): void {
    const { base, size } = this.ring(pipe)
    const to = at & (size - 1)
    const first = Math.min(from.length, size - to)
    this.kernel.bytes.set(from.subarray(0, first), base + to)
    if (first < from.length) this.kernel.bytes.set(from.subarray(first), base)
  }
  private copyOut(pipe: number, at: number, into: Uint8Array): void {
    const { base, size } = this.ring(pipe)
    const from = at & (size - 1)
    const first = Math.min(into.length, size - from)
    into.set(this.kernel.bytes.subarray(base + from, base + from + first))
    if (first < into.length) into.set(this.kernel.bytes.subarray(base, base + into.length - first), first)
  }
  private ring(pipe: number): { base: number; size: number } {
    return { base: this.kernel.ringOf(pipe), size: this.kernel.words[PIPE_BASE + pipe * I.WORDS + I.Bytes]! }
  }

  // Waiting

  /** For a datagram socket the first record with its head, as only `ioctl` asks. */
  unread(file: number): number {
    const from = this.get(this.socketOf(file), K.In) - 1
    return from < 0 ? 0 : this.kernel.held(from)
  }
  readiness(file: number, want: number): number {
    const socket = this.socketOf(file)
    const { words } = this.kernel
    const [read, write] = [want & Access.Read ? Ready.In : 0, want & Access.Write ? Ready.Out : 0]
    const error = this.get(socket, K.Error) ? Ready.Err : 0
    const state: SocketState = this.get(socket, K.State)
    if (state === SocketState.LISTENING) return this.get(socket, K.First) ? read : 0
    const from = this.get(socket, K.In) - 1
    if (this.get(socket, K.Type) === SocketType.DGRAM) return error | write | (this.kernel.held(from) > 0 ? read : 0)
    if (state === SocketState.NEW) return error | write | Ready.Hup
    if (state === SocketState.CONNECTING) return 0
    const shut = this.get(socket, K.Shut)
    const isOver = (shut & Shut.READ) !== 0 || words[PIPE_BASE + from * I.WORDS + I.Writers] === 0
    const isMute = (shut & Shut.WRITE) !== 0
    const canRead = isOver || this.kernel.held(from) > 0
    return error | (this.hasRoom(socket, isMute) ? write : 0) | (canRead ? read : 0) | (isOver && want & WANT_END ? Ready.End : 0) | (isOver && isMute ? Ready.Hup : 0)
  }
  /** Unix sockets tell of room only as long as there is some, and others also when a write would fail at once. */
  private hasRoom(socket: number, isMute: boolean): boolean {
    const isUnix = this.get(socket, K.Domain) === Domain.UNIX
    if (isMute && !isUnix) return true
    const peer = this.get(socket, K.Peer) - 1
    if (peer < 0) return true
    return this.kernel.hasRoom(this.get(peer, K.In) - 1)
  }
  watch(file: number, want: number, on: (list: number) => void): void {
    const socket = this.socketOf(file)
    const from = this.get(socket, K.In) - 1
    if (from < 0) return on(rowOf(socket) + K.Wait)
    on(PIPE_BASE + from * I.WORDS + I.ReadWait)
    const to = this.get(socket, K.Out) - 1
    if (want & Access.Write && to >= 0) this.kernel.watchRoom(to, on)
  }
}
const record = new Int32Array(RECORD_BYTES / 4)
const unasked = newReceived()
