/** The sockets of a program, with the calls that its libc makes. None of them waits. Each answers 0 or a number, or a negative errno. */
import {
  LONGEST_ADDRESS,
  Message,
  OptionLevel,
  SocketOption,
  TypeFlag,
} from "../../../kernel/abi/socket-wire.ts"
import { socketField } from "../audit/sockets.ts"
import { type Domain, Shut, SocketState, SocketType } from "../../../kernel/tables/sockets.ts"
import type { TableOwner } from "../../../kernel/core/host/table-owner.ts"
import { MAX_SOCKETS, Socket } from "../../../kernel/tables/rows.ts"
import type { Task } from "../../../kernel/worker/task/task.ts"
import type { World } from "../world.ts"
import { ProgramCalls } from "./program-calls.ts"

const HOW = TypeFlag.NONBLOCK | TypeFlag.CLOEXEC
const FLAGS = Message.NOSIGNAL | Message.DONTWAIT
const YES = new Uint8Array(Int32Array.of(1).buffer)
/** It waits for so many seconds, which is not at all. */
const AT_ONCE = new Uint8Array(Int32Array.of(1, 0).buffer)
const ERROR_BYTES = 4
/** So much finds room beside the other arguments of a call. */
const PIECE_BYTES = 16_384

export interface WithFiles {
  readonly bytes: Uint8Array<ArrayBuffer>
  /** The descriptors that the program has got. */
  readonly files: readonly number[]
  /** `CTRUNC` when some found no room. */
  readonly flags: number
}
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
  /** One message with open files. How many bytes found room. */
  sendFiles(fd: number, bytes: Uint8Array, files: readonly number[]): number {
    const list = new Uint8Array(Uint32Array.from(files).buffer)
    return this.made(this.calls.call("sendmsg", fd, bytes, FLAGS, null, list))
  }
  /** One message, and at most so many files. */
  receiveFiles(fd: number, most: number, room: number): WithFiles | number {
    const errno = this.calls.call("recvmsg", fd, most, FLAGS, null, room)
    if (errno < 0) return errno
    const [list, length, flags, count] = [1, 2, 3, 4]
    const files = this.calls.result(this.calls.word(count) * Int32Array.BYTES_PER_ELEMENT, list)
    return {
      bytes: this.calls.result(this.calls.word(length)),
      files: Array.from(new Int32Array(files.buffer)),
      flags: this.calls.word(flags),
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
function inUse(kernel: Pick<TableOwner, "words">): readonly number[] {
  const all = Array.from({ length: MAX_SOCKETS }, (_, at) => at)
  return all.filter((at) => socketField(kernel, at, Socket.State) !== SocketState.FREE)
}
export const socketsInUse = (kernel: Pick<TableOwner, "words">): number => inUse(kernel).length
/** How many of them wait for connections, or have another end that is still open. One that has closed keeps its row while it is named. */
export function socketsAtWork(kernel: Pick<TableOwner, "words">): number {
  const stateOf = (at: number): number => socketField(kernel, at, Socket.State)
  const isAtWork = (at: number): boolean => {
    if (stateOf(at) === SocketState.LISTENING) return true
    const peer = socketField(kernel, at, Socket.Peer)
    return peer !== 0 && stateOf(peer - 1) !== SocketState.GONE
  }
  return inUse(kernel).filter(isAtWork).length
}
