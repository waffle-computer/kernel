/** What `stopped.ts` tries with sockets: calls and ends that are cut short at every step. */
import type { Hand } from "../../../../../lab/combined/core/cases.ts"
import type { Stop } from "../../../../../lab/combined/core/stops.ts"
import { DupFlag } from "../../../kernel/abi/file-calls.ts"
import { BLOCK_BYTES } from "../../../kernel/tables/layout.ts"
import type { Task } from "../../../kernel/worker/task/task.ts"
import { OTHER } from "../world.ts"
import { childOf, thread } from "./relatives.ts"
import {
  Message,
  NO_DOMAIN,
  OptionLevel,
  SocketOption,
  TypeFlag,
} from "../../../kernel/abi/socket-wire.ts"
import { Domain, Shut, SocketType } from "../../../kernel/tables/sockets.ts"
import { close, net, netWith, read, socketPair, waits, write } from "./programs.ts"
import { ADDRESS, FLAGS, inet, LENGTH, RESULT, unix, VALUE } from "./socket-steps.ts"

const LITTLE = 100
/** More than one step of a call has. */
const LARGE = 20_000
const BUFFER = 4096
const VALUE_BYTES = 4
const PORT = 5000
const HERE = inet(PORT)
const NAME = unix("\0here")
const FILE = unix("/open/name")
const NOBODY = Uint8Array.of(NO_DOMAIN)
/** On, for 7 seconds. */
const LINGERS = Uint8Array.of(1, 0, 0, 0, 7, 0, 0, 0)
/** Another process makes calls, and then the one that called before goes on. */
export function as(h: Hand, task: Task, act: () => void): void {
  const { seat } = h.world
  const before = seat.proc
  seat.proc = task
  act()
  seat.proc = before
}
function withThread(h: Hand): void {
  thread(h, h.task, true)
  h.task.threaded = true
}
/** A pair, and another process that has both sockets too. */
function pairWithChild(h: Hand): Task {
  socketPair(h)
  return childOf(h, h.task, OTHER)
}
const socket = (h: Hand, type: number = SocketType.STREAM, domain = Domain.INET4): number =>
  net(h, "socket", domain, type, 0, RESULT)
/** Descriptor 0 listens, and one connection can wait. TypeScript takes as many as were asked for, and Rust one more. */
function listens(h: Hand, address = HERE): void {
  socket(h, SocketType.STREAM, address[0])
  netWith(h, "bind", 0, address)
  net(h, "listen", 0, h.world.kernel.core ? 0 : 1)
}
/** Descriptor 0 listens, and descriptor 1 has connected to it. */
function connected(h: Hand, address = HERE): void {
  listens(h, address)
  socket(h, SocketType.STREAM, address[0])
  netWith(h, "connect", 1, address)
}
const accept = (h: Hand): number => net(h, "accept4", 0, 0, 0, 0, RESULT)
/** Descriptor 0 gets datagrams, and descriptor 1 can send them. */
function datagrams(h: Hand): void {
  socket(h, SocketType.DGRAM)
  socket(h, SocketType.DGRAM)
  netWith(h, "bind", 0, HERE)
}
const sendTo = (h: Hand, bytes: number): number => netWith(h, "sendto", 1, HERE, BUFFER, bytes, 0)
const receive = (h: Hand, bytes: number): number =>
  net(h, "recvfrom", 0, BUFFER, bytes, 0, ADDRESS, LENGTH, RESULT, FLAGS)

/** What is made in one step. */
/** What the end of a process is tried with. */
interface SocketEnd {
  prepare(h: Hand): void
  /** The Worker is lost in this call, and not in the end. */
  call?(h: Hand): unknown
}
/** A child waits for bytes from the other side, which only its parent has. That side has bytes that nobody has read. */
function readsFromParent(h: Hand): void {
  const child = pairWithChild(h)
  write(h, 0, LITTLE)
  close(h, 0)
  as(h, child, () => {
    close(h, 1)
    waits(() => read(h, 0, LITTLE))
  })
}

/** Three connections wait, and each has sent something. */
function crowded(h: Hand): void {
  socket(h)
  netWith(h, "bind", 0, HERE)
  net(h, "listen", 0, 5)
  for (const fd of [1, 2, 3]) {
    socket(h)
    netWith(h, "connect", fd, HERE)
    write(h, fd, LITTLE)
  }
}
export const SOCKET_STOPS: Readonly<Record<string, Stop>> = {
  "make a pair of sockets": { call: (h) => socketPair(h) },
  "make a pair that closes with exec and doesn't wait": { call: (h) => socketPair(h, true) },
  "write to a socket": { prepare: (h) => void socketPair(h), call: (h) => write(h, 0, LITTLE) },
  "send on a connected stream": {
    prepare: (h) => void socketPair(h),
    call: (h) => net(h, "send", 0, BUFFER, LITTLE, 0, RESULT),
  },
  "write to a socket for somebody who waits": {
    prepare: (h) => {
      const child = pairWithChild(h)
      as(h, child, () => waits(() => read(h, 1, LITTLE)))
    },
    call: (h) => write(h, 0, LITTLE),
    wakes: true,
  },
  "write that fills a socket": {
    prepare: (h) => void socketPair(h),
    call: (h) => write(h, 0, BLOCK_BYTES),
    several: true,
  },
  "write to a socket that is full, in a thread": {
    prepare: (h) => {
      socketPair(h)
      write(h, 0, BLOCK_BYTES)
      withThread(h)
    },
    call: (h) => waits(() => write(h, 0, LITTLE)),
  },
  "read of a socket": {
    prepare: (h) => {
      socketPair(h)
      write(h, 0, LITTLE)
    },
    call: (h) => read(h, 1, LITTLE),
  },
  "read of a socket that makes room for somebody who waits": {
    prepare: (h) => {
      const child = pairWithChild(h)
      write(h, 0, BLOCK_BYTES)
      as(h, child, () => waits(() => write(h, 0, LITTLE)))
    },
    call: (h) => read(h, 1, 5000),
    wakes: true,
  },
  "read of a socket in a thread that has to wait": {
    prepare: (h) => {
      socketPair(h)
      withThread(h)
    },
    call: (h) => waits(() => read(h, 0, LITTLE)),
  },
  "look into a socket in a thread that has to wait": {
    prepare: (h) => {
      socketPair(h)
      withThread(h)
    },
    call: (h) => waits(() => net(h, "recv", 0, BUFFER, LITTLE, Message.PEEK, RESULT)),
  },
  "read of a socket whose other side is closed with bytes in it": {
    prepare: (h) => {
      socketPair(h)
      write(h, 0, LITTLE)
      close(h, 1)
    },
    call: (h) => read(h, 0, LITTLE),
  },
  "close a socket": {
    prepare: (h) => void socketPair(h),
    call: (h) => close(h, 0),
    several: true,
  },
  "close a socket with bytes in it, for somebody who waits": {
    prepare: (h) => readsFromParent(h),
    call: (h) => close(h, 1),
    wakes: true,
    several: true,
  },
  "close the second socket of a pair": {
    prepare: (h) => {
      socketPair(h)
      write(h, 0, LITTLE)
      close(h, 0)
    },
    call: (h) => close(h, 1),
    several: true,
  },
  "make a socket": { call: (h) => socket(h) },
  "make a socket for datagrams": { call: (h) => socket(h, SocketType.DGRAM) },
  "bind to a port": {
    prepare: (h) => void socket(h),
    call: (h) => netWith(h, "bind", 0, inet(0, [0, 0, 0, 0])),
  },
  "bind to a name": {
    prepare: (h) => void socket(h, SocketType.STREAM, Domain.UNIX),
    call: (h) => netWith(h, "bind", 0, NAME),
  },
  "bind to a path": {
    prepare: (h) => void socket(h, SocketType.STREAM, Domain.UNIX),
    call: (h) => netWith(h, "bind", 0, FILE),
  },
  "listen without a port": {
    prepare: (h) => void socket(h),
    call: (h) => net(h, "listen", 0, 5),
    wakes: true,
  },
  "listen again with more room, for somebody who waits": {
    prepare: (h) => {
      connected(h)
      const child = childOf(h, h.task, OTHER)
      as(h, child, () => {
        socket(h)
        waits(() => netWith(h, "connect", 2, HERE))
      })
    },
    call: (h) => net(h, "listen", 0, 5),
    wakes: true,
  },
  "connect to somebody who waits": {
    prepare: (h) => {
      listens(h)
      const child = childOf(h, h.task, OTHER)
      as(h, child, () => waits(() => accept(h)))
      socket(h)
    },
    call: (h) => netWith(h, "connect", 1, HERE),
    wakes: true,
  },
  "connect to a name": {
    prepare: (h) => {
      listens(h, NAME)
      socket(h, SocketType.STREAM, Domain.UNIX)
    },
    call: (h) => netWith(h, "connect", 1, NAME),
  },
  "connect to a path": {
    prepare: (h) => {
      listens(h, FILE)
      socket(h, SocketType.STREAM, Domain.UNIX)
    },
    call: (h) => netWith(h, "connect", 1, FILE),
  },
  "connect to nobody": {
    prepare: (h) => {
      datagrams(h)
      netWith(h, "connect", 1, HERE)
    },
    call: (h) => netWith(h, "connect", 1, NOBODY),
  },
  "connect to a listener that is full": {
    prepare: (h) => {
      connected(h)
      socket(h)
    },
    call: (h) => waits(() => netWith(h, "connect", 2, HERE)),
  },
  "connect that is refused at once and hears of it later": {
    prepare: (h) => {
      socket(h, SocketType.STREAM | TypeFlag.NONBLOCK)
      netWith(h, "connect", 0, HERE)
    },
    call: (h) => netWith(h, "connect", 0, HERE),
  },
  "connect that doesn't wait and is refused": {
    prepare: (h) => void socket(h, SocketType.STREAM | TypeFlag.NONBLOCK),
    call: (h) => netWith(h, "connect", 0, HERE),
  },
  "accept a connection, for somebody who waits for room": {
    prepare: (h) => {
      connected(h)
      const child = childOf(h, h.task, OTHER)
      as(h, child, () => {
        socket(h)
        waits(() => netWith(h, "connect", 2, HERE))
      })
    },
    call: (h) => accept(h),
    wakes: true,
  },
  "accept when nobody comes": { prepare: (h) => listens(h), call: (h) => waits(() => accept(h)) },
  "close a listener that has a connection": {
    prepare: (h) => connected(h),
    call: (h) => close(h, 0),
    wakes: true,
    several: true,
  },
  "shut down a connection for somebody who waits": {
    prepare: (h) => {
      connected(h)
      accept(h)
      const child = childOf(h, h.task, OTHER)
      as(h, child, () => waits(() => read(h, 2, LITTLE)))
    },
    call: (h) => net(h, "shutdown", 1, Shut.BOTH),
    wakes: true,
  },
  "set an option": {
    prepare: (h) => void socket(h),
    call: (h) =>
      net(h, "setsockopt", 0, OptionLevel.SOCKET, SocketOption.REUSEADDR, VALUE, VALUE_BYTES),
  },
  "say how long a socket lingers": {
    prepare: (h) => void socket(h),
    call: (h) => netWith(h, "setsockopt", 0, LINGERS, OptionLevel.SOCKET, SocketOption.LINGER),
  },
  "take the error of a socket": {
    prepare: (h) => {
      socket(h, SocketType.STREAM | TypeFlag.NONBLOCK)
      netWith(h, "connect", 0, HERE)
    },
    call: (h) => net(h, "getsockopt", 0, OptionLevel.SOCKET, SocketOption.ERROR, VALUE, LENGTH),
  },
  "send a datagram": { prepare: datagrams, call: (h) => sendTo(h, LITTLE) },
  "send a datagram to somebody who waits": {
    prepare: (h) => {
      datagrams(h)
      const child = childOf(h, h.task, OTHER)
      as(h, child, () => waits(() => receive(h, LITTLE)))
    },
    call: (h) => sendTo(h, LITTLE),
    wakes: true,
  },
  "send a large datagram": {
    prepare: datagrams,
    call: (h) => sendTo(h, LARGE),
    several: true,
  },
  "send a datagram to a port that nobody has": {
    prepare: (h) => {
      datagrams(h)
      netWith(h, "connect", 1, HERE)
      close(h, 0)
    },
    call: (h) => write(h, 1, LITTLE),
  },
  "receive a datagram": {
    prepare: (h) => {
      datagrams(h)
      sendTo(h, LITTLE)
    },
    call: (h) => receive(h, LITTLE),
  },
  "receive a large datagram": {
    prepare: (h) => {
      datagrams(h)
      sendTo(h, LARGE)
    },
    call: (h) => receive(h, LARGE),
    several: true,
  },
  "receive when nothing comes": {
    prepare: datagrams,
    call: (h) => waits(() => receive(h, LITTLE)),
  },
  "receive without waiting": {
    prepare: datagrams,
    call: (h) => net(h, "recv", 0, BUFFER, LITTLE, Message.DONTWAIT, RESULT),
  },
  "close a listener with three connections, for somebody who waits": {
    prepare: (h) => {
      crowded(h)
      const child = childOf(h, h.task, OTHER)
      close(h, 1)
      as(h, child, () => {
        close(h, 0)
        waits(() => read(h, 2, LITTLE))
      })
    },
    call: (h) => close(h, 0),
    wakes: true,
    several: true,
  },
  "dup onto a listener with three connections": {
    prepare: crowded,
    call: (h) => h.world.five.dup(1, 0, DupFlag.EXACT),
    wakes: true,
    several: true,
  },
  "dup onto a socket with bytes in it, for somebody who waits": {
    prepare: (h) => readsFromParent(h),
    call: (h) => {
      net(h, "socket", Domain.INET4, SocketType.STREAM, 0, RESULT)
      return h.world.five.dup(0, 1, DupFlag.EXACT)
    },
    wakes: true,
    several: true,
  },
  "look into a large datagram": {
    prepare: (h) => {
      datagrams(h)
      sendTo(h, LARGE)
    },
    call: (h) => net(h, "recv", 0, BUFFER, LARGE, Message.PEEK, RESULT),
    several: true,
  },
  "send a large datagram to somebody who waits": {
    prepare: (h) => {
      datagrams(h)
      const child = childOf(h, h.task, OTHER)
      as(h, child, () => waits(() => receive(h, LARGE)))
    },
    call: (h) => sendTo(h, LARGE),
    wakes: true,
    several: true,
  },
  "send a large datagram in a thread": {
    prepare: (h) => {
      datagrams(h)
      withThread(h)
    },
    call: (h) => sendTo(h, LARGE),
    several: true,
  },
  "shut down both sides for somebody who waits for room": {
    prepare: (h) => {
      const child = pairWithChild(h)
      write(h, 0, BLOCK_BYTES)
      as(h, child, () => waits(() => write(h, 0, LITTLE)))
    },
    call: (h) => net(h, "shutdown", 0, Shut.BOTH),
    wakes: true,
  },
  "shut down the reading of a local socket for somebody who waits for room": {
    prepare: (h) => {
      const child = pairWithChild(h)
      write(h, 0, BLOCK_BYTES)
      as(h, child, () => waits(() => write(h, 0, LITTLE)))
    },
    call: (h) => net(h, "shutdown", 1, Shut.READ),
    wakes: true,
  },
  // TypeScript refuses to shut a listener down, so there nothing changes.
  "shut down a listener that has three connections": {
    prepare: crowded,
    call: (h) => net(h, "shutdown", 0, Shut.READ),
    wakes: true,
    quiet: true,
  },
  "shut down a local listener for somebody who accepts": {
    prepare: (h) => {
      listens(h, NAME)
      const child = childOf(h, h.task, OTHER)
      as(h, child, () => waits(() => accept(h)))
    },
    call: (h) => net(h, "shutdown", 0, Shut.READ),
    wakes: true,
    quiet: true,
  },
  "send a datagram to nobody, for somebody who waits for one": {
    prepare: (h) => {
      datagrams(h)
      netWith(h, "connect", 1, HERE)
      close(h, 0)
      const child = childOf(h, h.task, OTHER)
      as(h, child, () => waits(() => read(h, 1, LITTLE)))
    },
    call: (h) => net(h, "send", 1, BUFFER, LITTLE, 0, RESULT),
    wakes: true,
  },
  "receive a large part in a thread, for somebody who waits for room": {
    prepare: (h) => {
      const child = pairWithChild(h)
      write(h, 0, BLOCK_BYTES)
      as(h, child, () => waits(() => write(h, 0, LITTLE)))
      withThread(h)
    },
    call: (h) => net(h, "recv", 1, BUFFER, LARGE, Message.WAITALL, RESULT),
    wakes: true,
    several: true,
  },
}
/** Whoever leaves has these. */
export const SOCKET_ENDS: Readonly<Record<string, SocketEnd>> = {
  "close a listener that has a connection, and be lost": {
    prepare: (h) => connected(h),
    call: (h) => close(h, 0),
  },
  "close a socket that somebody waits for, and be lost": {
    prepare: (h) => readsFromParent(h),
    call: (h) => close(h, 1),
  },
  "exit of the last that has a pair of sockets": {
    prepare: (h) => {
      socketPair(h)
      write(h, 0, LITTLE)
    },
  },
  "exit of the last that has a listener with a connection": { prepare: (h) => connected(h) },
  "exit of the last that has datagrams": {
    prepare: (h) => {
      datagrams(h)
      sendTo(h, LARGE)
    },
  },
  "exit of the last that has a listener with three connections": { prepare: crowded },
  "dup onto a listener with three connections, and be lost": {
    prepare: crowded,
    call: (h) => h.world.five.dup(1, 0, DupFlag.EXACT),
  },
  "send a large datagram in a thread, and be lost": {
    prepare: (h) => {
      datagrams(h)
      withThread(h)
    },
    call: (h) => sendTo(h, LARGE),
  },
  "look into a large datagram, and be lost": {
    prepare: (h) => {
      datagrams(h)
      sendTo(h, LARGE)
      withThread(h)
    },
    call: (h) => net(h, "recv", 0, BUFFER, LARGE, Message.PEEK, RESULT),
  },
}
/** In TypeScript the thread keeps its open file in a change of its own, before the one that puts it on the list. */
export const SOCKETS_KEEP_FIRST: readonly string[] = [
  "write to a socket that is full, in a thread",
  "read of a socket in a thread that has to wait",
  "look into a socket in a thread that has to wait",
]
/** TypeScript refuses these, so there they change nothing. */
export const SOCKETS_ONLY_IN_RUST: readonly string[] = ["connect to nobody"]
