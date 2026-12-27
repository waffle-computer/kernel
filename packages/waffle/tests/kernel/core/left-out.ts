/**
 * Where only the core in Rust does with sockets what Linux does. Nobody repairs these faults in TypeScript, so the random programs
 * go around such a call, and everything else is still compared. `like-linux.ts` and `repaired-sockets.ts` have a case for each.
 */
import { LONGEST_ADDRESS, OptionLevel, SocketOption } from "../../../kernel/abi/socket-wire.ts"
import { Kind } from "../../../kernel/core-ts/terminals/kernel/kinds.ts"
import {
  Domain,
  NetErrno,
  Option,
  Shut,
  type Sockets,
  SocketState,
  SocketType,
} from "../../../kernel/core-ts/terminals/kernel/sockets.ts"
import {
  LONGEST_DATAGRAM,
  LONGEST_DATAGRAM6,
  MAX_SOCKETS,
  Socket,
  SOCKET_BASE,
} from "../../../kernel/core-ts/terminals/kernel/rows.ts"
import { I as Pipe, PIPE_BASE } from "../../../kernel/core-ts/combined/kernel/layout.ts"
import { BLOCK_BYTES, F, type Kernel, NONE, P } from "../core.ts"
import { socketsOf } from "./sockets.ts"

const WORD_BYTES = 4

/** A call for a socket, before it is made. */
interface Call {
  readonly uid: number
  readonly kernel: Kernel
  readonly sockets: Sockets
  readonly socket: number
  readonly args: readonly number[]
  readonly memory: WebAssembly.Memory
}
type Differs = (call: Call) => boolean

const stateOf = ({ sockets, socket }: Call): SocketState => sockets.get(socket, Socket.State)
const domainOf = ({ sockets, socket }: Call): Domain => sockets.get(socket, Socket.Domain)
const isStream = ({ sockets, socket }: Call): boolean =>
  sockets.get(socket, Socket.Type) === SocketType.STREAM
/** It never had anybody at its other end. */
const isAlone = (call: Call): boolean =>
  stateOf(call) === SocketState.NEW || stateOf(call) === SocketState.LISTENING

/** An address of the other family. TypeScript takes both for any socket. */
function isOfOtherFamily(call: Call, at: number): boolean {
  const [own, theirs] = [domainOf(call), new Uint8Array(call.memory.buffer)[call.args[at]!]]
  return own + theirs! === Domain.INET4 + Domain.INET6 && own !== (theirs as Domain)
}
/**
 * Somebody has the port or the name that this socket wants, and TypeScript says something else about that. It lets others in beside
 * every connection and beside nobody else, whatever `SO_REUSEADDR` says.
 */
function isHeldOtherwise(call: Call): boolean {
  const { sockets, args, memory } = call
  const [, at, length] = args as readonly [number, number, number]
  if (length < 3 || length > LONGEST_ADDRESS) return false
  const address = new Uint8Array(memory.buffer, at, length)
  const name = address.subarray(1).join()
  const port = address[1]! * 256 + address[2]!
  const isLocal = domainOf(call) === Domain.UNIX
  const shares = (socket: number): boolean =>
    (sockets.get(socket, Socket.Options) & Option.REUSEADDR) !== 0
  return Array.from({ length: MAX_SOCKETS }, (_, other) => other).some((other) => {
    const state: SocketState = sockets.get(other, Socket.State)
    if (state === SocketState.FREE || state === SocketState.LISTENING) return false
    const isConnection = state === SocketState.CONNECTED || state === SocketState.CONNECTING
    if (!isConnection && !(shares(call.socket) && shares(other))) return false
    if ((sockets.get(other, Socket.Domain) === Domain.UNIX) !== isLocal) return false
    return isLocal
      ? sockets.nameOf(other).join() === name
      : port !== 0 && sockets.get(other, Socket.Port) === port
  })
}
function isPath({ args, memory }: Call): boolean {
  const [domain, first] = new Uint8Array(memory.buffer, args[1])
  return domain === (Domain.UNIX as number) && first !== 0 && args[2]! > 1
}
/** TypeScript doesn't ask whether they may write to the file of a socket. The first user may do everything. */
const isPathForOthers = (call: Call): boolean => call.uid !== 0 && isPath(call)
/** TypeScript looks for the path first, and only then at the family of the socket. */
const isPathForInternet = (call: Call): boolean => domainOf(call) !== Domain.UNIX && isPath(call)
/** A second one lets those in who wait. TypeScript wakes nobody. */
function mayWakeSomebody({ sockets, socket }: Call): boolean {
  return sockets.get(socket, Socket.Queued) >= sockets.get(socket, Socket.Backlog)
}
function hasOtherName({ sockets, socket }: Call): boolean {
  const peer = sockets.get(socket, Socket.Peer) - 1
  return peer >= 0 && sockets.get(peer, Socket.NameLength) !== 0
}
/** One of IPv6 may be a little longer, and TypeScript has one limit for both. */
function isLongForIpv4(call: Call): boolean {
  const bytes = call.args[2]!
  const isSix = !isStream(call) && domainOf(call) === Domain.INET6
  return isSix && bytes > LONGEST_DATAGRAM && bytes <= LONGEST_DATAGRAM6
}
/** An option that only some kinds have. */
function isOfOtherKind(call: Call): boolean {
  const [, level] = call.args
  if (level === (OptionLevel.SOCKET as number)) return false
  if (level === (OptionLevel.IPV6 as number) || domainOf(call) === Domain.UNIX) return true
  return level === (OptionLevel.TCP as number) && !isStream(call)
}

/** How many bytes a pipe takes now. */
function roomIn(kernel: Kernel, pipe: number): number {
  const row = PIPE_BASE + pipe * Pipe.WORDS
  const mayGrow = kernel.words[row + Pipe.Block] === NONE && kernel.hasRoom(pipe)
  return (mayGrow ? BLOCK_BYTES : kernel.words[row + Pipe.Bytes]!) - kernel.held(pipe)
}
/** When the reader closes while a local send waits, TypeScript says that the connection is broken, and not that it was reset. */
function waitsForLocal(call: Call, bytes: number): boolean {
  if (!isStream(call) || domainOf(call) !== Domain.UNIX) return false
  const to = call.sockets.get(call.socket, Socket.Out) - 1
  return to >= 0 && bytes > roomIn(call.kernel, to)
}
/** The bytes of a list of pieces. */
function bytesIn({ args, memory }: Call): number {
  const [, list, count] = args as readonly [number, number, number]
  const words = new DataView(memory.buffer)
  const lengths = Array.from({ length: count }, (_, i) => words.getUint32(list + i * 8 + 4, true))
  return lengths.reduce((sum, length) => sum + length, 0)
}
/**
 * TypeScript doesn't shut a listener down, and doesn't tell the other side of a local socket. A second time it wakes nobody, and it
 * doesn't say that both sides of the connection are over.
 */
function isShutOtherwise(call: Call): boolean {
  const { args, kernel, sockets, socket } = call
  const how = args[1]!
  const shut = sockets.get(socket, Socket.Shut)
  const from = sockets.get(socket, Socket.In) - 1
  const hasAll = from >= 0 && kernel.words[PIPE_BASE + from * Pipe.WORDS + Pipe.Writers] === 0
  const isOver = (shut & Shut.WRITE) !== 0 && hasAll
  const isAgain = (shut & how) === how || isOver
  return domainOf(call) === Domain.UNIX || stateOf(call) === SocketState.LISTENING || isAgain
}

const receives: Differs = (call) =>
  isStream(call) && domainOf(call) === Domain.UNIX && isAlone(call)
/** TypeScript looks at the port of an address first, and then at its family. */
const isForLocal = ({ args, memory }: Call): boolean =>
  new Uint8Array(memory.buffer)[args[4]!] === (Domain.UNIX as number)
const sends: Differs = (call) => isLongForIpv4(call) || waitsForLocal(call, call.args[2]!)
const sendsTo: Differs = (call) => isOfOtherFamily(call, 4) || isForLocal(call) || sends(call)
const DIFFERS: Readonly<Record<string, Differs>> = {
  bind: (call) =>
    isOfOtherFamily(call, 1) ||
    isPathForInternet(call) ||
    (isStream(call) && isHeldOtherwise(call)),
  listen(call) {
    if (stateOf(call) === SocketState.LISTENING) return mayWakeSomebody(call)
    return domainOf(call) === Domain.UNIX && call.sockets.nameOf(call.socket).length === 0
  },
  connect: (call) =>
    isOfOtherFamily(call, 1) ||
    isPathForInternet(call) ||
    isPathForOthers(call) ||
    stateOf(call) === SocketState.LISTENING,
  shutdown: isShutOtherwise,
  getpeername: (call) => domainOf(call) === Domain.UNIX && hasOtherName(call),
  getsockopt(call) {
    const [, level, name, , lengthAt] = call.args
    const room = new DataView(call.memory.buffer).getUint32(lengthAt!, true)
    const isLinger = level === (OptionLevel.SOCKET as number) && name === SocketOption.LINGER
    return isOfOtherKind(call) || isLinger || room % WORD_BYTES !== 0
  },
  setsockopt: isOfOtherKind,
  read: receives,
  write: (call) => waitsForLocal(call, bytesIn(call)),
  recv: receives,
  recvfrom: receives,
  recvmsg: receives,
  send: sends,
  sendto: sendsTo,
  sendmsg: sendsTo,
  accept4: () => false,
}

/** What a program gives to a call, for this core. Undefined when both don't do the same with it. */
export function argumentsFor(
  kernel: Kernel,
  slot: number,
  memory: WebAssembly.Memory,
  name: string,
  args: readonly number[],
): readonly number[] | undefined {
  const differs = DIFFERS[name]
  const file = differs ? kernel.file(slot, args[0]!) : NONE
  if (file === NONE || kernel.fileWord(file, F.Kind) !== (Kind.SOCKET as number)) return args
  const sockets = socketsOf(kernel)
  const uid = kernel.proc(kernel.homeOf(slot), P.Uid)
  const call: Call = { uid, kernel, sockets, socket: sockets.socketOf(file), args, memory }
  if (differs!(call)) return undefined
  // A queue for N connections takes N in TypeScript, and one more on Linux.
  if (name === "listen" && !kernel.core) return [args[0]!, args[1]! + 1]
  // Only Rust knows the name of a client that isn't a file.
  if (name === "accept4" && domainOf(call) === Domain.UNIX)
    return [args[0]!, 0, 0, ...args.slice(3)]
  return args
}

/** TypeScript forgets that a reset has ended a send with a part of its bytes. Now the next call hears of it on both. */
export function remind(forgetful: Kernel, other: Kernel): void {
  const [sockets, theirs] = [socketsOf(forgetful), socketsOf(other)]
  for (let socket = 0; socket < MAX_SOCKETS; socket++) {
    const error = theirs.get(socket, Socket.Error)
    const isForgotten =
      error === (NetErrno.CONNRESET as number) && !sockets.get(socket, Socket.Error)
    if (!isForgotten) continue
    const word = SOCKET_BASE + socket * Socket.WORDS + Socket.Error
    forgetful.update(() => forgetful.set(word, error))
  }
}
/**
 * TypeScript doesn't wake everybody when a socket is shut down, when the other side resets it, or when nobody takes its datagram:
 * not who waits to send, and not who polls only for errors. This wakes them, before those that were woken go on.
 */
export class Forgotten {
  private readonly shut = new Int32Array(MAX_SOCKETS)
  private readonly errors = new Int32Array(MAX_SOCKETS)
  private readonly outgoing = new Int32Array(MAX_SOCKETS)
  constructor(
    private readonly kernel: Kernel,
    private readonly sockets = socketsOf(kernel),
  ) {}
  /** How each socket is now. */
  look(): void {
    for (let socket = 0; socket < MAX_SOCKETS; socket++) this.lookAt(socket)
  }
  private lookAt(socket: number): void {
    this.shut[socket] = this.isFree(socket) ? 0 : this.sockets.get(socket, Socket.Shut)
    this.errors[socket] = this.isFree(socket) ? 0 : this.sockets.get(socket, Socket.Error)
    this.outgoing[socket] = this.isFree(socket) ? 0 : this.sockets.get(socket, Socket.Out)
  }
  wake(): void {
    for (let socket = 0; socket < MAX_SOCKETS; socket++) {
      if (this.isFree(socket)) continue
      const error = this.sockets.get(socket, Socket.Error)
      const isShut = this.sockets.get(socket, Socket.Shut) !== this.shut[socket]
      if (isShut || (error !== 0 && error !== this.errors[socket])) this.wakeAll(socket)
    }
    this.look()
  }
  private isFree(socket: number): boolean {
    return this.sockets.get(socket, Socket.State) === (SocketState.FREE as number)
  }
  private wakeAll(socket: number): void {
    const { kernel, sockets } = this
    const [from, to] = [sockets.get(socket, Socket.In), this.outgoing[socket]!]
    const isMute = (sockets.get(socket, Socket.Shut) & Shut.WRITE) !== 0
    const lists = [from && listOf(from, Pipe.ReadWait), isMute && to && listOf(to, Pipe.WriteWait)]
    kernel.update(() => {
      for (const list of lists) if (list) kernel.wakeWaiters(list)
      return 0
    })
  }
}
/** A list of the pipe that a socket names so. */
const listOf = (named: number, list: Pipe): number => PIPE_BASE + (named - 1) * Pipe.WORDS + list
/** TypeScript never sets this word, because it can't tell it. */
export function forgetLingers(words: Int32Array): void {
  for (let socket = 0; socket < MAX_SOCKETS; socket++)
    words[SOCKET_BASE + socket * Socket.WORDS + Socket.Linger] = 0
}
