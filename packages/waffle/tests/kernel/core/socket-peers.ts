/**
 * How long the row of a closed socket stays, and who the other side of a connection is told to be. Every way to end one side has to
 * keep the count of those that name it.
 */
import { Hand } from "../../../../../lab/combined/core/cases.ts"
import { OptionLevel, SocketOption, TypeFlag } from "../../../kernel/abi/socket-wire.ts"
import { PASSED_FILE_BASE } from "../../../kernel/tables/regions.ts"
import { BrokenWord } from "../../../kernel/core/shared-numbers.ts"
import { F, G } from "../../../kernel/tables/layout.ts"
import {
  MAX_SOCKETS,
  Network,
  NETWORK_BASE,
  PassedFile,
  Socket,
} from "../../../kernel/tables/rows.ts"
import { Domain, NetErrno, Shut, SocketState, SocketType } from "../../../kernel/tables/sockets.ts"
import { PLACES as BROKEN } from "../../../tooling/kernel-numbers.ts"
import { countsOf } from "../audit/counts.ts"
import { socketField } from "../audit/sockets.ts"
import { coreNamed } from "./builds.ts"
import { Channel } from "./file-channel.ts"
import { coreFile } from "./files.ts"
import { type Cases, type Findings, runCases } from "./findings.ts"
import { reachesOthersBy, settle } from "./gateways.ts"
import { childOf } from "./relatives.ts"
import { capacity } from "./socket-pollers.ts"
import { inet, LENGTH, unix, VALUE } from "./socket-steps.ts"
import { chooseCore } from "./version.ts"

const HERE = unix("\0here")
const LOCAL = inet(5014)
const FAR = inet(80, [10, 0, 0, 1])
const QUICK = SocketType.STREAM | TypeFlag.NONBLOCK
const BYTE = 0x51
const UNKNOWN = 0xffff_ffff
const NO_PEER = [0, UNKNOWN, UNKNOWN].join()

/** Each count of peers against the rows, and no closed row stays that nobody names. */
function checkPeers({ f, h }: Channel): void {
  const { kernel } = h.world
  const named = new Int32Array(MAX_SOCKETS)
  const rows = Array.from({ length: MAX_SOCKETS }, (_, row) => row)
  const used = rows.filter((row) => socketField(kernel, row, Socket.State) !== SocketState.FREE)
  for (const row of used) {
    const peer = socketField(kernel, row, Socket.Peer)
    if (peer !== 0) named[peer - 1]!++
  }
  for (const row of used) {
    f.equal(`peers of row ${row}`, socketField(kernel, row, Socket.Peers), named[row])
    const isGone = socketField(kernel, row, Socket.State) === SocketState.GONE
    f.isTrue(`row ${row} stays for nobody`, !isGone || named[row]! > 0)
    const queue = [Socket.FirstPassed, Socket.LastPassed].map((at) => socketField(kernel, row, at))
    f.isTrue(`closed row ${row} has files`, !isGone || queue.every((word) => word === 0))
  }
  f.isWhole(h)
}
function nothingLeft(c: Channel, ...files: readonly number[]): void {
  for (const fd of files) {
    c.close(fd)
    checkPeers(c)
  }
  c.checkCounts(0, 0)
  c.f.equal("socket rows left", c.socketCount(), 0)
  c.f.equal("pipes left", countsOf(c.h.world.kernel).pipes, 0)
}
/** What `SO_PEERCRED` says: the process, the user and the group. */
function peerOf(c: Channel, fd: number): string {
  const { view } = c.program
  view.setUint32(LENGTH, 3 * Uint32Array.BYTES_PER_ELEMENT, true)
  c.must("getsockopt", fd, OptionLevel.SOCKET, SocketOption.PEERCRED, VALUE, LENGTH)
  return new Uint32Array(view.buffer, VALUE, 3).join()
}
/** `act` ends the system at the first row of the queued files, which has no file. */
function breaks({ f, h }: Channel, place: number, act: () => unknown): void {
  let error: unknown
  try {
    act()
  } catch (thrown) {
    error = thrown
  }
  f.isTrue("it went on", error instanceof WebAssembly.RuntimeError)
  f.equal("the place", h.world.kernel.words[G.Broken], (1 << BrokenWord.PLACE_BITS) | place)
}
const channel = (f: Findings): Channel => new Channel(f, new Hand(false))

/** A client that waits behind a full listener. */
function waiting(c: Channel): { listener: number; first: number; client: number } {
  const listener = c.listener(LOCAL, 0)
  const first = c.socket()
  c.f.equal("fill the queue", c.connect(first, LOCAL), 0)
  const client = c.socket(Domain.INET4, QUICK)
  c.f.equal("wait", c.connect(client, LOCAL), NetErrno.INPROGRESS)
  checkPeers(c)
  return { listener, first, client }
}
/** The same client gets a connection to a new listener, and the row of the old attempt is free. */
function reconnects(c: Channel, client: number): readonly number[] {
  const { f } = c
  const before = c.socketCount()
  const listener = c.listener(LOCAL)
  f.equal("connect again", c.connect(client, LOCAL), 0)
  checkPeers(c)
  f.equal("accept", c.accept(listener), 0)
  const server = c.told
  // The listener and the new child came. What the failed attempt had left went.
  f.isTrue("the old attempt keeps a row", c.socketCount() <= before + 2)
  f.equal("send", c.send(client, BYTE, 1), 0)
  c.receives(server, BYTE, 1)
  return [listener, server]
}

/** More than one change could write if each of these wrote as much as it likes, see `LISTENER_CHANGE`. */
function closesFull(f: Findings, isGone: (index: number) => boolean): void {
  const c = channel(f)
  const many = capacity(c)
  const listener = c.listener(HERE, many)
  const file = c.h.open("/open/a")
  const clients = Array.from({ length: many }, () => {
    const client = c.socket(Domain.UNIX)
    f.equal("connect", c.connect(client, HERE), 0)
    f.equal("send", c.sendFiles(client, [file]), 0)
    return client
  })
  const live = clients.filter((client, index) => {
    if (!isGone(index)) {
      // So the close of the listener is the last end of this pipe.
      c.must("shutdown", client, Shut.WRITE)
      return true
    }
    c.close(client)
    return false
  })
  c.checkCounts(many, 0)
  checkPeers(c)
  c.close(listener)
  f.equal("every file came back", c.h.row(file, F.Refs), 1)
  c.checkCounts(0, 0)
  checkPeers(c)
  for (const client of live) c.close(client)
  nothingLeft(c)
}

const cases: Cases = {
  "a waiting client that is refused lets go of its child when it connects again"(f) {
    const c = channel(f)
    const { listener, first, client } = waiting(c)
    c.close(listener)
    checkPeers(c)
    f.equal("nobody", c.name(client, "getpeername"), NetErrno.NOTCONN)
    f.equal("refused", c.connect(client, LOCAL), NetErrno.CONNREFUSED)
    checkPeers(c)
    nothingLeft(c, ...reconnects(c, client), client, first)
  },
  "a client that was admitted and then reset can connect again"(f) {
    const c = channel(f)
    const { listener, first, client } = waiting(c)
    f.equal("accept the first", c.accept(listener), 0)
    const server = c.told
    checkPeers(c)
    c.close(listener)
    checkPeers(c)
    f.equal("reset", c.connect(client, LOCAL), NetErrno.CONNRESET)
    // They have the port until then.
    for (const fd of [server, first]) c.close(fd)
    checkPeers(c)
    nothingLeft(c, ...reconnects(c, client), client)
  },
  "a waiting client that shuts down or closes takes its child with it"(f) {
    for (const how of [Shut.READ, Shut.WRITE, Shut.BOTH, undefined]) {
      const c = channel(f)
      const { listener, first, client } = waiting(c)
      const before = c.socketCount()
      if (how === undefined) c.close(client)
      else c.must("shutdown", client, how)
      checkPeers(c)
      f.equal("rows given back", before - c.socketCount(), how === undefined ? 2 : 1)
      if (how !== undefined)
        f.equal("its connect was reset", c.option(client, SocketOption.ERROR), NetErrno.CONNRESET)
      nothingLeft(c, listener, first, ...(how === undefined ? [] : [client]))
    }
  },
  "the end of a refused attempt through a gateway leaves the next one alone"(f) {
    const c = channel(f)
    const { kernel } = c.h.world
    const { slot } = c.h.task
    const gateway = c.socket()
    reachesOthersBy(kernel, slot, gateway)
    const client = c.socket(Domain.INET4, QUICK)
    f.equal("connect", c.connect(client, FAR), NetErrno.INPROGRESS)
    f.equal("first attempt", c.accept(gateway), 0)
    const old = c.told
    f.equal("refuse", settle(kernel, slot, old, NetErrno.CONNREFUSED), 0)
    checkPeers(c)
    f.equal("hear of it", c.connect(client, FAR), NetErrno.CONNREFUSED)
    f.equal("connect again", c.connect(client, FAR), NetErrno.INPROGRESS)
    f.equal("second attempt", c.accept(gateway), 0)
    const next = c.told
    f.equal("late answer", settle(kernel, slot, old, 0), -NetErrno.CONNRESET)
    c.close(old)
    checkPeers(c)
    f.equal("settle", settle(kernel, slot, next, 0), 0)
    f.equal("connected", c.connect(client, FAR), 0)
    f.equal("send", c.send(client, BYTE, 1), 0)
    c.receives(next, BYTE, 1)
    nothingLeft(c, next, client, gateway)
  },
  "a refused client doesn't keep the row that the gateway has closed"(f) {
    const c = channel(f)
    const { kernel } = c.h.world
    const { slot } = c.h.task
    const gateway = c.socket()
    reachesOthersBy(kernel, slot, gateway)
    const client = c.socket(Domain.INET4, QUICK)
    const before = c.socketCount()
    f.equal("connect", c.connect(client, FAR), NetErrno.INPROGRESS)
    f.equal("accept", c.accept(gateway), 0)
    const attempt = c.told
    f.equal("refuse", settle(kernel, slot, attempt, NetErrno.CONNREFUSED), 0)
    c.close(attempt)
    checkPeers(c)
    f.equal("rows", c.socketCount(), before)
    nothingLeft(c, client, gateway)
  },
  "either side of a Unix connection can close first and keeps its name for the other"(f) {
    for (const clientFirst of [true, false]) {
      const c = channel(f)
      const listener = c.listener(HERE)
      const client = c.socket(Domain.UNIX)
      const name = unix("\0client")
      c.bind(client, name)
      f.equal("connect", c.connect(client, HERE), 0)
      f.equal("accept", c.accept(listener), 0)
      const server = c.told
      c.close(listener)
      const [first, last] = clientFirst ? [client, server] : [server, client]
      c.close(first)
      checkPeers(c)
      const expected = clientFirst ? name : HERE
      f.equal("its name", c.name(last, "getpeername"), expected.join())
      c.close(c.listener(expected))
      f.equal("the connection is over", c.receive(last, 1), 0)
      f.equal("no bytes", c.told, 0)
      nothingLeft(c, last)
    }
  },
  "a full listener closes while its clients are there": (f) => closesFull(f, () => false),
  "a full listener closes after its clients": (f) => closesFull(f, () => true),
  "a full listener closes after every other client": (f) =>
    closesFull(f, (index) => index % 2 === 0),
  "each listen says who the next clients are connected to"(f) {
    const c = channel(f)
    const listener = c.socket(Domain.UNIX)
    f.equal("a new socket", peerOf(c, listener), NO_PEER)
    c.bind(listener, HERE)
    f.equal("a bound one", peerOf(c, listener), NO_PEER)
    c.must("listen", listener, 2)
    const own = peerOf(c, listener)
    f.isTrue("it says its own", own.startsWith(`${c.h.task.pid},`))
    const [before, after] = [c.socket(Domain.UNIX), c.socket(Domain.UNIX)]
    f.equal("connect", c.connect(before, HERE), 0)
    // A child has the listener too.
    const other = childOf(c.h, c.h.task)
    new Channel(f, c.h, other).must("listen", listener, 2)
    f.equal("connect later", c.connect(after, HERE), 0)
    f.equal("the first maker", peerOf(c, before), own)
    f.isTrue("the second maker", peerOf(c, after).startsWith(`${other.pid},`))
    c.h.world.processes.end(other.slot, 0)
    f.isTrue("it has ended", peerOf(c, after).startsWith(`${other.pid},`))
    nothingLeft(c, before, after, listener)
  },
  "TCP tells nobody who is there"(f) {
    const c = channel(f)
    const listener = c.listener(LOCAL)
    const client = c.socket()
    f.equal("connect", c.connect(client, LOCAL), 0)
    f.equal("accept", c.accept(listener), 0)
    const server = c.told
    for (const fd of [listener, client, server]) f.equal(`peer of ${fd}`, peerOf(c, fd), NO_PEER)
    nothingLeft(c, server, client, listener)
  },
  "a queued row without a file ends the system and says which row"(f) {
    const c = channel(f)
    const [send, receive] = c.pair()
    f.equal("send", c.sendFiles(send, [send]), 0)
    const { kernel } = c.h.world
    kernel.words[PASSED_FILE_BASE + PassedFile.File] = 0
    breaks(c, BROKEN.QueuedRowWithoutFile, () => c.take(receive, 1))
  },
  "a dropped row without a file does the same"(f) {
    const c = channel(f)
    const { words } = c.h.world.kernel
    // The first row of the table, which is free.
    words[NETWORK_BASE + Network.FirstDropped] = 1
    words[NETWORK_BASE + Network.LastDropped] = 1
    breaks(c, BROKEN.DroppedRowWithoutFile, () =>
      c.net("socket", Domain.UNIX, SocketType.STREAM, 0, VALUE),
    )
  },
  "a search finds no files in what is left of a closed listener's connection"(f) {
    const c = channel(f)
    const file = c.h.open("/open/a")
    const listener = c.listener(HERE)
    const client = c.socket(Domain.UNIX)
    f.equal("connect", c.connect(client, HERE), 0)
    f.equal("send", c.sendFiles(client, [file]), 0)
    c.close(listener)
    checkPeers(c)
    const [send, receive] = c.pair()
    f.equal("send itself", c.sendFiles(send, [receive]), 0)
    // The row of the first message is used again, and the client still names the closed connection.
    c.close(receive)
    f.equal("the file", c.h.row(file, F.Refs), 1)
    nothingLeft(c, send, client)
  },
}

await chooseCore(coreNamed(process.env.LAB_CORE), coreFile)
await runCases(cases, () => false)
