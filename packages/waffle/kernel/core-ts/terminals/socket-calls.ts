/** The system calls of sockets, `runtime_net` in docs/host-abi.md. Each answers a positive errno, or 0. */
import { isOwnAddress, isWildcard } from "../../../browser/net/own-address.ts"
import { BLOCK, GONE } from "../../abi/calls.ts"
import { type BlockingImport, Restart, type Seat, type SystemCall } from "../../abi/placement.ts"
import { EADDRINUSE, EAFNOSUPPORT, EALREADY, EBADF, ECONNREFUSED, EEXIST, EFAULT, EINPROGRESS, EINTR, EINVAL, ENAMETOOLONG, ENOPROTOOPT, ENOTCONN, ENOTSOCK, ENOTSUP, EPIPE, EPROTONOSUPPORT, type Guest } from "../../abi/wire.ts"
import { INET4_BYTES, INET6_BYTES, IPV6_V6ONLY, LINGER_BYTES, LONGEST_ADDRESS, Message, OptionLevel, Protocol, RING_BYTES, SocketOption, TCP_NODELAY, TIMEVAL_BYTES, TypeFlag } from "../../abi/socket-wire.ts"
import type { CombinedCalls } from "../combined/calls.ts"
import { FileType, newStat, ROOT_INO } from "../../tables/files.ts"
import { F, P } from "../../tables/layout.ts"
import type { AddedImport } from "../../modules.ts"
import type { Task } from "../../worker/task/task.ts"
import { Kind } from "../../tables/kinds.ts"
import { type Address, Domain, newAddress, newReceived, Option, SocketState, SocketType } from "../../tables/sockets.ts"
import { LONGEST_NAME, type Sockets } from "./kernel/sockets.ts"
import { Socket as K } from "../../tables/rows.ts"

/** Of one without a name. */
const SOCKET_MODE = 0o777
const NONBLOCK_FILE = 4
const LOOPBACK4 = 127
const SLASH = 47
const LONGEST_LIMIT = 0x7fffffff
const text = new TextDecoder()

const remembered = (level: number, name: number): Option | 0 => {
  if (level === (OptionLevel.TCP as number)) return name === TCP_NODELAY ? Option.NODELAY : 0
  if (level === (OptionLevel.IPV6 as number)) return name === IPV6_V6ONLY ? Option.V6ONLY : 0
  if (level !== (OptionLevel.SOCKET as number)) return 0
  if (name === (SocketOption.REUSEADDR as number)) return Option.REUSEADDR
  if (name === (SocketOption.KEEPALIVE as number)) return Option.KEEPALIVE
  return name === (SocketOption.BROADCAST as number) ? Option.BROADCAST : 0
}
/** The wire form of this computer's address, or of `host`. */
function hostBytes(domain: Domain, port: number, isAny: boolean, host: Uint8Array): Uint8Array {
  const isV4 = domain === Domain.INET4
  const wire = new Uint8Array(isV4 ? INET4_BYTES : INET6_BYTES)
  wire[1] = port >> 8
  wire[2] = port & 0xff
  if (isAny) return wire
  if (host.length > 0) wire.set(host, 3)
  else wire.set(isV4 ? [LOOPBACK4, 0, 0, 1] : [1], isV4 ? 3 : 3 + 15)
  return wire
}
/** Reads the address of the wire form, or answers an errno. The bytes are nobody else's. */
function parse(bytes: Uint8Array, out: Address): number {
  out.port = out.inode = out.named = 0
  out.name = bytes.subarray(0, 0)
  if (bytes[0] === Domain.UNIX) {
    out.domain = Domain.UNIX
    out.isLocal = true
    out.isAny = false
    out.name = bytes.subarray(1)
    return 0
  }
  const isV4 = bytes[0] === Domain.INET4
  if (!isV4 && bytes[0] !== Domain.INET6) return EAFNOSUPPORT
  if (bytes.length < (isV4 ? INET4_BYTES : INET6_BYTES)) return EINVAL
  out.domain = isV4 ? Domain.INET4 : Domain.INET6
  out.port = (bytes[1]! << 8) | bytes[2]!
  const host = bytes.subarray(3, isV4 ? INET4_BYTES : INET6_BYTES - 4)
  out.host = host
  out.isAny = isWildcard(host)
  out.isLocal = isOwnAddress(host)
  return 0
}

type Limit = K.ReceiveLimit | K.SendLimit
/** When the calls give up that wait on a socket with a time limit. */
const ends = new WeakMap<Task, number>()
/** In `ends`: a handler has run meanwhile, and that ends such a call, whatever the handler's flags say. */
const HANDLED = -1
/** Without a time limit in this Worker no call looks for one. */
let someHaveLimits = false
/** Whether the call may wait: not once the socket's own time limit is over. */
function mayWait(p: Task, sockets: Sockets, file: number, limit: Limit): boolean {
  const ms = sockets.get(sockets.socketOf(file), limit)
  if (ms === 0) return true
  someHaveLimits = true
  const end = ends.get(p) ?? performance.now() + ms
  ends.set(p, end)
  return performance.now() < end
}
/** What a call that may wait answers goes through here. */
function limited(p: Task, result: number): number {
  const end = someHaveLimits ? ends.get(p) : undefined
  if (end === undefined) return result
  if (result === BLOCK) p.deadline = end
  else ends.delete(p)
  return result
}
/** For `read` and `write`, which other files make again after a handler. */
const wasHandled = (p: Task): boolean => someHaveLimits && ends.get(p) === HANDLED && ends.delete(p)
/** Reads a `timeval` as milliseconds, or answers -1. */
function readLimit(view: DataView, at: number, length: number): number {
  if (length !== TIMEVAL_BYTES) return -1
  const seconds = Number(view.getBigInt64(at, true))
  const micros = Number(view.getBigInt64(at + 8, true))
  if (seconds < 0 || micros < 0 || micros >= 1e6) return -1
  return Math.min(LONGEST_LIMIT, seconds * 1000 + Math.ceil(micros / 1000))
}

export function addSocketCalls(calls: CombinedCalls, sockets: Sockets): void {
  calls.added[Kind.SOCKET] = {
    type: FileType.SOCKET,
    isWhole: true,
    unread: (file) => sockets.unread(file),
    describe(file, out) {
      out.mode = SOCKET_MODE
      out.uid = calls.kernel.fileWord(file, F.Uid)
      out.gid = calls.kernel.fileWord(file, F.Gid)
    },
    read(p, file, into, nonblock) {
      if (wasHandled(p)) return -EINTR
      return limited(p, sockets.read(p.slot, file, !nonblock && mayWait(p, sockets, file, K.ReceiveLimit), into, false))
    },
    write(p, file, from, nonblock) {
      if (wasHandled(p)) return -EINTR
      const sent = limited(p, sockets.write(p.slot, file, !nonblock && mayWait(p, sockets, file, K.SendLimit), from))
      return sent === -EPIPE ? calls.brokenPipe(p) : sent
    },
  }
}

export function socketImports(seat: Seat<Task>, guest: Guest, calls: CombinedCalls, sockets: Sockets): Record<string, AddedImport> {
  const { kernel, files } = calls
  const address = newAddress()
  const received = newReceived()
  const found = newStat()
  const code = (result: number): number => (result < 0 && result !== BLOCK && result !== GONE ? -result : result)
  const fileOf = (fd: number): number => {
    const file = calls.fileOf(seat.proc, fd)
    if (file < 0) return -EBADF
    return kernel.fileWord(file, F.Kind) === (Kind.SOCKET as number) ? file : -ENOTSOCK
  }
  const isNonblocking = (file: number): boolean => (kernel.fileWord(file, F.Flags) & NONBLOCK_FILE) !== 0
  const waits = (file: number, flags: number, limit: Limit): boolean =>
    !(flags & Message.DONTWAIT) && !isNonblocking(file) && mayWait(seat.proc, sockets, file, limit)

  // Addresses

  function readAddress(at: number, length: number): number {
    length >>>= 0
    if (!guest.holds(at, length)) return EFAULT
    if (length === 0) return EINVAL
    return length > LONGEST_ADDRESS ? ENAMETOOLONG : parse(guest.bytes.slice(at, at + length), address)
  }
  const isPath = (): boolean => address.domain === Domain.UNIX && address.name.length > 0 && address.name[0] !== 0
  /** The name up to its first zero. */
  const pathOf = (): string => {
    const end = address.name.indexOf(0)
    return text.decode(end < 0 ? address.name : address.name.subarray(0, end))
  }
  /** Where the path of an address starts. What follows may have to wait. */
  const cwd = (): number => {
    calls.mayWait(seat.proc)
    calls.actFor(seat.proc.home)
    if (address.name[0] === SLASH) return ROOT_INO
    return calls.cwd(seat.proc)
  }
  /** Finds the socket behind a path. */
  function lookUp(): number {
    if (!isPath()) return 0
    const errno = files.waited(files.stat(cwd(), pathOf(), true, found))
    if (errno < 0) return code(errno)
    if (found.type !== FileType.SOCKET) return ECONNREFUSED
    address.inode = files.identityOf(found.row)
    address.named = found.aux
    return 0
  }
  /** How much room the program has for an address, up to the longest one, or -1 when that is not in its memory. It says 0 for both when it wants none. */
  function roomFor(at: number, lengthAt: number): number {
    if (!at && !lengthAt) return 0
    if (!guest.holds(lengthAt, 4)) return -1
    const room = Math.min(guest.view.getUint32(lengthAt, true), 1 + LONGEST_NAME)
    return guest.holds(at, room) ? room : -1
  }
  /** Writes as much of an address as there is room for, and its whole length. A call that has asked for the room before says how much there was. */
  function writeAddress(at: number, lengthAt: number, domain: Domain, port: number, name: Uint8Array, isAny = false, room = roomFor(at, lengthAt)): number {
    if (!at && !lengthAt) return 0
    if (room < 0) return EFAULT
    const wire = domain === Domain.UNIX ? new Uint8Array(1 + name.length) : hostBytes(domain, port, isAny, name)
    wire[0] = domain
    if (domain === Domain.UNIX) wire.set(name, 1)
    guest.bytes.set(wire.subarray(0, room), at)
    guest.view.setUint32(lengthAt, wire.length, true)
    return 0
  }
  function nameTo(fd: number, at: number, lengthAt: number, ofPeer: boolean): number {
    const file = fileOf(fd)
    return file < 0 ? -file : nameOf(file, at, lengthAt, ofPeer)
  }
  function nameOf(file: number, at: number, lengthAt: number, ofPeer: boolean, room?: number): number {
    const socket = sockets.socketOf(file)
    const domain: Domain = sockets.get(socket, K.Domain)
    const state: SocketState = sockets.get(socket, K.State)
    const port = sockets.get(socket, ofPeer ? K.PeerPort : K.Port)
    if (ofPeer && (state === SocketState.CONNECTING || (state !== SocketState.CONNECTED && !port))) return ENOTCONN
    // A Unix socket keeps its own name there, and any other one the address of another computer that it talks to.
    const kept = sockets.nameOf(socket)
    const isUnix = domain === Domain.UNIX
    const isElsewhere = !isUnix && kept.length > 0
    const isAny = !ofPeer && (!port || isElsewhere || (state !== SocketState.CONNECTED && (sockets.get(socket, K.Options) & Option.ANY) !== 0))
    return writeAddress(at >>> 0, lengthAt >>> 0, domain, port, ofPeer === isUnix ? new Uint8Array(0) : kept, isAny, room)
  }

  // Making them

  function open(domain: number, type: number, protocol: number, out: number): number {
    const base = type & TypeFlag.BASE
    if (!guest.holds(out >>> 0, 4)) return EFAULT
    if (domain < (Domain.INET4 as number) || domain > (Domain.UNIX as number)) return EAFNOSUPPORT
    if (base !== (SocketType.STREAM as number) && (base !== (SocketType.DGRAM as number) || domain === (Domain.UNIX as number))) return ENOTSUP
    const only = base === (SocketType.STREAM as number) ? Protocol.TCP : Protocol.UDP
    if (protocol !== (Protocol.ANY as number) && protocol !== (only as number)) return EPROTONOSUPPORT
    const fd = sockets.open(seat.proc.home, domain, base, (type & TypeFlag.NONBLOCK) !== 0, (type & TypeFlag.CLOEXEC) !== 0)
    if (fd < 0) return -fd
    guest.view.setUint32(out >>> 0, fd, true)
    return 0
  }
  function pair(domain: number, type: number, _protocol: number, out: number): number {
    if (!guest.holds(out >>> 0, 8)) return EFAULT
    if (domain !== (Domain.UNIX as number) || (type & TypeFlag.BASE) !== (SocketType.STREAM as number)) return ENOTSUP
    const fds = sockets.pair(seat.proc.home, (type & TypeFlag.NONBLOCK) !== 0, (type & TypeFlag.CLOEXEC) !== 0)
    if (typeof fds === "number") return -fds
    guest.view.setUint32(out >>> 0, fds[0], true)
    guest.view.setUint32((out >>> 0) + 4, fds[1], true)
    return 0
  }
  function bind(fd: number, at: number, length: number): number {
    const file = fileOf(fd)
    if (file < 0) return -file
    const wrong = readAddress(at >>> 0, length)
    if (wrong) return wrong
    if (!isPath()) return code(sockets.bind(file, address))
    // The file and the name of the socket are one change, so no program finds one without the other.
    const socket = sockets.socketOf(file)
    const mode = 0o777 & ~kernel.proc(seat.proc.home, P.Umask)
    const errno = files.waited(files.node(cwd(), pathOf(), FileType.SOCKET, mode, (ino) => {
      address.inode = files.identityOf(ino)
      return sockets.bindWithin(socket, address) || socket + 1
    }))
    return errno === -EEXIST ? EADDRINUSE : code(errno)
  }

  // Bytes. What a call needs beyond four arguments is kept here.

  const more = { address: 0, length: 0, room: 0, out: 0, outFlags: 0, fds: 0, count: 0, outCount: 0 }
  seat.notes.push({
    putAside() {
      const kept = { ...more }
      const end = ends.get(seat.proc)
      ends.delete(seat.proc)
      return () => {
        Object.assign(more, kept)
        if (end !== undefined) ends.set(seat.proc, HANDLED)
      }
    },
    forget: () => void ends.delete(seat.proc),
  })
  /** Only for a place that the call has asked for: the view may end before any other. */
  const store = (at: number, value: number): void => {
    if (at) guest.view.setUint32(at, value, true)
  }
  function endSend(): number {
    store(more.out, seat.progress)
    seat.progress = 0
    return 0
  }
  function sent(result: number, flags: number): number {
    if (result === -EPIPE && !(flags & Message.NOSIGNAL)) return code(calls.brokenPipe(seat.proc))
    return code(result)
  }
  function send(fd: number, at: number, length: number, flags: number): number {
    const file = fileOf(fd)
    if (file < 0) return -file
    at >>>= 0
    length >>>= 0
    if (!guest.holds(at, length) || !guest.holds(more.out, 4)) return EFAULT
    if (flags & ~(Message.DONTWAIT | Message.NOSIGNAL) || more.count > 0) return ENOTSUP
    const socket = sockets.socketOf(file)
    if (sockets.get(socket, K.Type) === SocketType.DGRAM) return sendOne(file, guest.bytes.subarray(at, at + length), flags)
    const wait = waits(file, flags, K.SendLimit)
    do {
      const n = sockets.write(seat.proc.slot, file, wait, guest.bytes.subarray(at + seat.progress, at + length))
      if (n === BLOCK) return BLOCK
      if (n < 0) return seat.progress > 0 ? endSend() : sent(n, flags)
      seat.progress += n
    } while (seat.progress < length)
    return endSend()
  }
  function sendOne(file: number, from: Uint8Array, flags: number): number {
    if (more.length > 0) {
      const wrong = readAddress(more.address, more.length)
      if (wrong) return wrong
    }
    const n = sockets.send(seat.proc.slot, file, from, more.length > 0 ? address : undefined)
    if (n < 0) return sent(n, flags)
    store(more.out, n)
    return 0
  }
  /** Asked before anything is taken from the socket. A place that nobody wants is at 0. */
  function holdsResults(): boolean {
    more.room = roomFor(more.address, more.length)
    return more.room >= 0 && guest.holds(more.out, 4) && guest.holds(more.outFlags, 4) && guest.holds(more.outCount, 4)
  }
  function receive(fd: number, at: number, length: number, flags: number): number {
    const file = fileOf(fd)
    if (file < 0) return -file
    at >>>= 0
    length >>>= 0
    if (!guest.holds(at, length) || !holdsResults()) return EFAULT
    if (flags & ~(Message.PEEK | Message.WAITALL | Message.TRUNC | Message.DONTWAIT | Message.NOSIGNAL | Message.CLOEXEC)) return ENOTSUP
    const socket = sockets.socketOf(file)
    const peek = (flags & Message.PEEK) !== 0
    if (sockets.get(socket, K.Type) === SocketType.DGRAM) return receiveOne(file, guest.bytes.subarray(at, at + length), flags, peek)
    const wait = waits(file, flags, K.ReceiveLimit)
    const takesAll = !peek && (flags & Message.WAITALL) !== 0
    let n = 0
    do {
      n = sockets.read(seat.proc.slot, file, wait, guest.bytes.subarray(at + seat.progress, at + length), peek)
      if (n === BLOCK) return BLOCK
      if (n < 0) return seat.progress > 0 ? endReceive(0) : code(n)
      seat.progress += n
    } while (n > 0 && takesAll && seat.progress < length)
    return endReceive(0)
  }
  function endReceive(flags: number): number {
    store(more.out, seat.progress)
    store(more.outFlags, flags)
    store(more.outCount, 0)
    if (more.length) store(more.length, 0)
    seat.progress = 0
    return 0
  }
  function receiveOne(file: number, into: Uint8Array, flags: number, peek: boolean): number {
    received.length = received.port = 0
    const n = sockets.receive(seat.proc.slot, file, waits(file, flags, K.ReceiveLimit), into, peek, received)
    if (n < 0) return code(n)
    store(more.out, flags & Message.TRUNC ? received.length : n)
    store(more.outFlags, received.length > n ? Message.TRUNC : 0)
    store(more.outCount, 0)
    // The socket receives no more. Whoever sends has a port.
    if (!received.port) {
      if (more.length) store(more.length, 0)
      return 0
    }
    const domain: Domain = sockets.get(sockets.socketOf(file), K.Domain)
    return writeAddress(more.address, more.length, domain, received.port, new Uint8Array(0), false, more.room)
  }
  const keep = (at: number, length: number, out: number, outFlags = 0, fds = 0, count = 0, outCount = 0): void => {
    more.address = at >>> 0
    more.length = length >>> 0
    more.out = out >>> 0
    more.outFlags = outFlags >>> 0
    more.fds = fds >>> 0
    more.count = count
    more.outCount = outCount >>> 0
  }
  /** A call that waits no longer than its socket allows. With a limit it is not made again after a handler. */
  const waiting = (arity: number, call: SystemCall, end: () => number, signature?: string, keep?: (...args: never[]) => void): BlockingImport => ({
    arity,
    call: (a, b, c, d, e) => limited(seat.proc, call(a, b, c, d, e)),
    get restart() {
      return ends.has(seat.proc) ? Restart.NOHAND : Restart.SYS
    },
    interrupted: () => (seat.progress > 0 ? end() : EINTR),
    ...(signature && keep && { wide: { signature, keep } }),
  })
  const sends = (signature: string, kept: (...args: never[]) => void): BlockingImport => waiting(4, send, endSend, signature, kept)
  const receives = (signature: string, kept: (...args: never[]) => void): BlockingImport => waiting(4, receive, () => endReceive(0), signature, kept)

  // Options

  function option(file: number, level: number, name: number): number {
    const socket = sockets.socketOf(file)
    const bit = remembered(level, name)
    if (bit) return sockets.get(socket, K.Options) & bit ? 1 : 0
    if (level !== (OptionLevel.SOCKET as number)) return -ENOPROTOOPT
    switch (name as SocketOption) {
      case SocketOption.TYPE:
        return sockets.get(socket, K.Type)
      case SocketOption.ERROR:
        return sockets.takeError(socket)
      case SocketOption.DOMAIN:
        return sockets.get(socket, K.Domain)
      case SocketOption.ACCEPTCONN:
        return sockets.get(socket, K.State) === SocketState.LISTENING ? 1 : 0
      case SocketOption.PROTOCOL:
        if (sockets.get(socket, K.Domain) === Domain.UNIX) return 0
        return sockets.get(socket, K.Type) === SocketType.STREAM ? Protocol.TCP : Protocol.UDP
      case SocketOption.SNDBUF:
      case SocketOption.RCVBUF:
        return RING_BYTES
      case SocketOption.PEERCRED:
        return sockets.get(socket, K.PeerPid)
      default:
        return -ENOPROTOOPT
    }
  }

  const limitOf = (level: number, name: number): Limit | 0 => {
    if (level !== (OptionLevel.SOCKET as number)) return 0
    if (name === (SocketOption.RCVTIMEO as number)) return K.ReceiveLimit
    return name === (SocketOption.SNDTIMEO as number) ? K.SendLimit : 0
  }
  /** What `getsockopt` writes, word by word. A negative errno in front says that it writes nothing. */
  function optionWords(file: number, level: number, name: number): number[] {
    const limit = limitOf(level, name)
    if (limit) {
      const ms = sockets.get(sockets.socketOf(file), limit)
      return [Math.floor(ms / 1000), 0, (ms % 1000) * 1000, 0]
    }
    const value = option(file, level, name)
    // The process, the user and the group.
    return name === (SocketOption.PEERCRED as number) && level === (OptionLevel.SOCKET as number) ? [value, 0, 0] : [value]
  }
  function connect(fd: number, at: number, length: number): number {
    const file = fileOf(fd)
    if (file < 0) return -file
    const wrong = readAddress(at >>> 0, length) || lookUp()
    const errno = wrong || code(sockets.connect(seat.proc.slot, file, address, !waits(file, 0, K.SendLimit)))
    // Its own time limit ended the wait of the same call.
    return errno === EALREADY && !isNonblocking(file) ? EINPROGRESS : errno
  }
  function accept(fd: number, at: number, lengthAt: number, flags: number): number {
    const file = fileOf(fd)
    if (file < 0) return -file
    const room = roomFor(at >>> 0, lengthAt >>> 0)
    if (room < 0 || !guest.holds(more.out, 4)) return EFAULT
    const socket = sockets.accept(seat.proc.slot, file, waits(file, 0, K.ReceiveLimit), (flags & TypeFlag.NONBLOCK) !== 0, (flags & TypeFlag.CLOEXEC) !== 0)
    if (socket < 0) return code(socket)
    store(more.out, socket)
    const accepted = calls.madeFile(seat.proc, socket)
    // Another thread has closed it at once.
    return accepted < 0 ? 0 : nameOf(accepted, at, lengthAt, true, room)
  }
  const keepOut = (_fd: number, _at: number, _length: number, _flags: number, out: number): void => keep(0, 0, out)

  return {
    "runtime_net.socket": open,
    "runtime_net.socketpair": pair,
    "runtime_net.bind": { seldom: bind },
    "runtime_net.listen": (fd: number, backlog: number) => {
      const file = fileOf(fd)
      return file < 0 ? -file : code(sockets.listen(file, backlog))
    },
    // A connection on this computer is there at once, unless too many wait for the listener.
    "runtime_net.connect": waiting(3, connect, () => EINTR),
    "runtime_net.accept4": waiting(4, accept, () => EINTR, "iiiii", keepOut),
    "runtime_net.getsockname": (fd: number, at: number, lengthAt: number) => nameTo(fd, at, lengthAt, false),
    "runtime_net.getpeername": (fd: number, at: number, lengthAt: number) => nameTo(fd, at, lengthAt, true),
    "runtime_net.getsockopt": (fd: number, level: number, name: number, at: number, lengthAt: number) => {
      const file = fileOf(fd)
      if (file < 0) return -file
      at >>>= 0
      lengthAt >>>= 0
      if (!guest.holds(lengthAt, 4)) return EFAULT
      const words = optionWords(file, level, name)
      if (words[0]! < 0) return -words[0]!
      const room = Math.min(guest.view.getUint32(lengthAt, true) >>> 2, words.length)
      if (!guest.holds(at, room * 4)) return EFAULT
      const { view } = guest
      for (let i = 0; i < room; i++) view.setInt32(at + i * 4, words[i]!, true)
      view.setUint32(lengthAt, room * 4, true)
      return 0
    },
    "runtime_net.setsockopt": (fd: number, level: number, name: number, at: number, length: number) => {
      const file = fileOf(fd)
      if (file < 0) return -file
      if (!guest.holds(at >>> 0, length) || length < 4) return EINVAL
      // Closing never waits here, so the only time that matters is none.
      if (level === (OptionLevel.SOCKET as number) && name === (SocketOption.LINGER as number)) {
        if (length < LINGER_BYTES) return EINVAL
        sockets.setOption(file, Option.RESET, guest.view.getInt32(at >>> 0, true) !== 0 && guest.view.getInt32((at >>> 0) + 4, true) === 0)
        return 0
      }
      const limit = limitOf(level, name)
      if (limit) {
        const ms = readLimit(guest.view, at >>> 0, length)
        if (ms >= 0) sockets.setLimit(file, limit, ms)
        return ms < 0 ? EINVAL : 0
      }
      const bit = remembered(level, name)
      if (bit) sockets.setOption(file, bit, guest.view.getInt32(at >>> 0, true) !== 0)
      const isSize = level === (OptionLevel.SOCKET as number) && (name === (SocketOption.SNDBUF as number) || name === (SocketOption.RCVBUF as number))
      return bit || isSize ? 0 : ENOPROTOOPT
    },
    "runtime_net.send": sends("iiiii", keepOut),
    "runtime_net.recv": receives("iiiii", keepOut),
    "runtime_net.sendto": sends("iiiiiii", (_fd: number, _at: number, _length: number, _flags: number, to: number, toLength: number, out: number) => keep(to, toLength, out)),
    "runtime_net.recvfrom": receives("iiiiiiii", (_fd: number, _at: number, _length: number, _flags: number, from: number, fromLength: number, out: number, outFlags: number) =>
      keep(from, fromLength, out, outFlags)),
    // Descriptors in a message are refused when they are sent, so none can arrive.
    "runtime_net.sendmsg": sends("iiiiiiiii", (_fd: number, _at: number, _length: number, _flags: number, to: number, toLength: number, fds: number, count: number, out: number) =>
      keep(to, toLength, out, 0, fds, count)),
    "runtime_net.recvmsg": receives("iiiiiiiiiii", (
      _fd: number, _at: number, _length: number, _flags: number, from: number, fromLength: number, fds: number, _room: number, out: number, outFlags: number, outCount: number,
    ) => keep(from, fromLength, out, outFlags, fds, 0, outCount)),
    "runtime_net.shutdown": (fd: number, how: number) => {
      const file = fileOf(fd)
      if (file < 0) return -file
      return how < 1 || how > 3 ? EINVAL : code(sockets.shutdown(file, how))
    },
  }
}
