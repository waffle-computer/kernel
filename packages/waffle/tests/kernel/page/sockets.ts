/** The sockets of a program, with the calls that its libc makes. None of them waits. Each answers 0 or a number, or a negative errno. */
import {
  LONGEST_ADDRESS,
  Message,
  OptionLevel,
  SocketOption,
  TypeFlag,
} from "../../../kernel/abi/socket-wire.ts"
import { addedTo } from "../../../kernel/core-install.ts"
import {
  type Domain,
  type Kernel,
  MAX_SOCKETS,
  Shut,
  Socket,
  SocketState,
  SocketType,
  type Task,
} from "../core.ts"
import type { World } from "../world.ts"
import { ProgramCalls } from "./program-calls.ts"

const HOW = TypeFlag.NONBLOCK | TypeFlag.CLOEXEC
const FLAGS = Message.NOSIGNAL | Message.DONTWAIT
const YES = new Uint8Array(Int32Array.of(1).buffer)
/** It waits for so many seconds, which is not at all. */
const AT_ONCE = new Uint8Array(Int32Array.of(1, 0).buffer)
const ERROR_BYTES = 4
/** A file goes with something else. */
const ONE_BYTE = Uint8Array.of(1)
/** So much finds room beside the other arguments of a call. */
const PIECE_BYTES = 16_384

export interface Datagram {
  readonly bytes: Uint8Array<ArrayBuffer>
  /** The address of whoever has sent it. */
  readonly from: Uint8Array
}
export class Sockets {
  private readonly calls: ProgramCalls
  constructor(world: World, task: Task) {
    this.calls = new ProgramCalls(world, task)
  }
  /** The descriptor that a call has written, when it has gone well. */
  private made(errno: number): number {
    return errno < 0 ? errno : this.calls.word()
  }
  open(domain: Domain, type = SocketType.STREAM): number {
    return this.made(this.calls.call("socket", domain, type | HOW, 0))
  }
  /** As servers do, so that they can listen where connections of an earlier one still are. */
  reuse(fd: number): number {
    return this.calls.call("setsockopt", fd, OptionLevel.SOCKET, SocketOption.REUSEADDR, YES)
  }
  /** Closing it throws away what is on its way, and the other end hears of a reset. */
  resetAtEnd(fd: number): number {
    return this.calls.call("setsockopt", fd, OptionLevel.SOCKET, SocketOption.LINGER, AT_ONCE)
  }
  /** Why it failed. It is told once. */
  takeError(fd: number): number {
    return this.made(
      this.calls.call("getsockopt", fd, OptionLevel.SOCKET, SocketOption.ERROR, ERROR_BYTES),
    )
  }
  bind(fd: number, address: Uint8Array): number {
    return this.calls.call("bind", fd, address)
  }
  listen(fd: number, backlog: number): number {
    return this.calls.call("listen", fd, backlog)
  }
  connect(fd: number, address: Uint8Array): number {
    return this.calls.call("connect", fd, address)
  }
  accept(fd: number): number {
    return this.made(this.calls.call("accept4", fd, null, HOW))
  }
  /** Lets whoever is at the other end have an open file too. */
  give(fd: number, file: number): number {
    const files = new Uint8Array(Int32Array.of(file).buffer)
    return this.calls.call("sendmsg", fd, ONE_BYTE, FLAGS, null, files)
  }
  /** The descriptor of a file that somebody gives, once it is there. */
  take(fd: number): number {
    const errno = this.calls.call("recvmsg", fd, ONE_BYTE.length, FLAGS, null, 1)
    return errno < 0 ? errno : this.calls.word(1)
  }
  /** Says that no more bytes come. */
  finish(fd: number): number {
    return this.calls.call("shutdown", fd, Shut.WRITE)
  }
  /** How many bytes found room. */
  send(fd: number, bytes: Uint8Array): number {
    for (let done = 0; ;) {
      const piece = bytes.subarray(done, done + PIECE_BYTES)
      const errno = this.calls.call("send", fd, piece, FLAGS)
      if (errno < 0) return done || errno
      const count = this.calls.word()
      done += count
      if (done === bytes.length || count < piece.length) return done
    }
  }
  /** One datagram. */
  sendTo(fd: number, bytes: Uint8Array, address: Uint8Array): number {
    return this.made(this.calls.call("sendto", fd, bytes, FLAGS, address))
  }
  receiveFrom(fd: number): Datagram | number {
    const errno = this.calls.call("recvfrom", fd, PIECE_BYTES, FLAGS, LONGEST_ADDRESS)
    if (errno < 0) return errno
    const [address, length, count] = [1, 2, 3]
    return {
      bytes: this.calls.result(this.calls.word(count)),
      from: this.calls.result(this.calls.word(length), address),
    }
  }
  /** What is there now. Nothing after the last byte. */
  receive(fd: number, most: number): Uint8Array | number {
    const parts: Uint8Array[] = []
    for (let left = most; left > 0;) {
      const room = Math.min(left, PIECE_BYTES)
      const errno = this.calls.call("recv", fd, room, FLAGS)
      if (errno < 0 && parts.length === 0) return errno
      const count = errno < 0 ? 0 : this.calls.word(1)
      parts.push(this.calls.result(count))
      left -= count
      // An error that comes behind these bytes is for the next call.
      if (count < room) break
    }
    return new Uint8Array(Buffer.concat(parts))
  }
}
/** All that aren't free, with those that no program has any more. */
function inUse(kernel: Kernel): readonly number[] {
  const { sockets } = addedTo(kernel)
  const all = Array.from({ length: MAX_SOCKETS }, (_, at) => at)
  return all.filter((at) => sockets.get(at, Socket.State) !== SocketState.FREE)
}
export const socketsInUse = (kernel: Kernel): number => inUse(kernel).length
/** How many of them wait for connections, or have another end. */
export function socketsAtWork(kernel: Kernel): number {
  const { sockets } = addedTo(kernel)
  const isAtWork = (at: number): boolean =>
    sockets.get(at, Socket.State) === SocketState.LISTENING || sockets.get(at, Socket.Peer) !== 0
  return inUse(kernel).filter(isAtWork).length
}
