/** The cases of `repaired.ts` about sockets: who hears of a change, and what a call says that others have ended. */
import { Hand } from "../../../../../lab/combined/core/cases.ts"
import {
  IPV6_V6ONLY,
  Message,
  OptionLevel,
  SocketOption,
  TypeFlag,
} from "../../../kernel/abi/socket-wire.ts"
import { FdFlag } from "../../../kernel/abi/wire.ts"
import { Ready } from "../../../kernel/core-ts/combined/kernel/kernel.ts"
import { Network, NETWORK_BASE } from "../../../kernel/core-ts/terminals/kernel/rows.ts"
import {
  Domain,
  NetErrno,
  Shut,
  SocketType,
} from "../../../kernel/core-ts/terminals/kernel/sockets.ts"
import { Errno, Signal } from "../core.ts"
import { eventsOf } from "./eventful.ts"
import { EDGE, EventProgram } from "./eventful-program.ts"
import type { Cases, Findings } from "./findings.ts"
import { forEnd, forErrors, toRead, toWrite } from "./polling.ts"
import { BUFFER } from "./program.ts"
import {
  ADDRESS,
  ADDRESS_ROOM,
  inet,
  inet6,
  LENGTH,
  putAddress,
  putRoom,
  RESULT,
  unix,
  VALUE,
} from "./socket-steps.ts"
import { locksAll } from "./programs.ts"
import { socketState } from "./socket-state.ts"
import { capacity, crowded, polling, resetDuringRead } from "./socket-pollers.ts"
import { handles, interrupt, onWaits, onWakes, Talker, two } from "./talker.ts"

const PORT = 5000
const HERE = inet(PORT)
/** On another computer. */
const ONE = 0x4f
/** What a handler with `SA_RESTART` answers. */
const RAN_AND_RESTARTS = 1 | 2
const LONG_MS = 7000
/** More than a connection has room for. */
const TOO_MUCH = 100_000
/** One call moves no more, as on Linux. */
const LONGEST_CALL = 0x7ffff000
/** The largest memory, in pages. */
const FOUR_GIB = 65536
const KINDS = [
  [Domain.INET4, "of the internet"],
  [Domain.UNIX, "of this computer"],
] as const

/** This one only Rust says. */
const ENOBUFS = 42
/** Errors and the end of the other side are told in any case. */
const NOTHING = 0
/** An `epoll` of the first process. The core that is tried makes its calls. */
class Watcher {
  readonly f: Findings
  readonly h: Hand
  readonly program: EventProgram
  readonly epoll: number
  constructor({ f, h }: Talker) {
    this.f = f
    this.h = h
    eventsOf(h.world)
    this.program = new EventProgram(h)
    this.epoll = this.program.epoll()!
  }
  watch(fd: number, events: number): void {
    this.f.equal(`watch ${fd}`, this.program.watch(this.epoll, fd, events), 0)
  }
  /** Takes what there is to tell. */
  look(): string {
    this.f.equal("a short epoll_wait", this.program.wait(this.epoll, 0), 0)
    return this.program.told
  }
  tells(what: string, want: string): void {
    this.f.equal(`what the epoll tells ${what}`, this.look(), want)
  }
  /** Sleeps until there is something, and somebody has to wake it. */
  waits(want: string): void {
    this.f.equal("epoll_wait", this.program.wait(this.epoll, LONG_MS), 0)
    this.f.equal("what the epoll tells then", this.program.told, want)
  }
}

/** The two ends of a new connection. */
function ends(talker: Talker, domain: Domain, at = HERE): readonly [number, number] {
  if (domain === Domain.UNIX) return talker.pair()
  const listener = talker.listener(at)
  const client = talker.socket()
  talker.f.equal("connect", talker.connect(client, at), 0)
  talker.f.equal("accept", talker.accept(listener), 0)
  return [client, talker.told]
}
const addressFor = (domain: Domain): Uint8Array => (domain === Domain.UNIX ? unix("\0there") : HERE)
const otherFor = (domain: Domain): Uint8Array =>
  domain === Domain.UNIX ? unix("\0elsewhere") : inet(5001)
/** Nothing more has room in it. */
function fill(talker: Talker, fd: number): void {
  talker.f.equal("fill", talker.send(fd, ONE, TOO_MUCH, Message.DONTWAIT), 0)
}
function turn(talker: Talker, fd: number, level: OptionLevel, option: number, on: boolean): void {
  talker.program.view.setInt32(VALUE, Number(on), true)
  talker.must("setsockopt", fd, level, option, VALUE, 4)
}
const share = (talker: Talker, fd: number, on = true): void =>
  turn(talker, fd, OptionLevel.SOCKET, SocketOption.REUSEADDR, on)
const listen = (talker: Talker, fd: number): number | undefined => talker.net("listen", fd, 4)
const bindAgain = (talker: Talker, fd: number, address = HERE): number | undefined =>
  talker.net("bind", fd, ...putAddress(talker.program.place.memory!, address))
/** Two sockets with the same port, which both share it. The first one has the lower number. */
function atOnePort(talker: Talker): readonly [number, number] {
  const both = [talker.socket(), talker.socket()] as const
  for (const fd of both) {
    share(talker, fd)
    talker.bind(fd, HERE)
  }
  return both
}
/** A case for each kind of connection. */
const ofBoth = (name: string, run: (f: Findings, domain: Domain) => void): Cases =>
  Object.fromEntries(KINDS.map(([domain, kind]) => [`${name}, ${kind}`, (f) => run(f, domain)]))

/** A single close can wake a different process in every word of every queued client's list. */
function endCrowded(f: Findings, finish: (server: Talker, listener: number) => void): void {
  const client = crowded(f)
  const { h } = client
  const server = new Talker(f, h, h.world.tasks[1]!)
  const listener = server.listener(HERE, capacity(client))
  const fds = Array.from({ length: capacity(client) }, () => {
    const fd = client.socket()
    f.equal("connect", client.connect(fd, HERE), 0)
    return fd
  })
  const awake = polling(client, fds.map(toRead))
  const watcher = new Watcher(client)
  const last = fds.at(-1)!
  watcher.watch(last, Ready.In | EDGE)
  watcher.tells("before close", "")
  // By the penultimate socket the eager clears are exhausted. Leave the final reset for epoll.
  resetDuringRead(client, fds.at(-2)!, () => finish(server, listener))
  const { program } = awake()
  f.equal("poll the same socket again", program.poll(toRead(last)), 0)
  f.equal("the reset is visible", program.heard, "1 in+err+hup")
  watcher.tells("the reset", `${last} in+err+hup`)
  watcher.tells("no second edge", "")
  f.equal("read again", client.receive(last), NetErrno.CONNRESET)
  f.isWhole(h)
}

export const socketCases: Cases = {
  ...socketState,
  "socket state signals an edge only after TCP gets backlog space"(f) {
    const h = new Hand(false)
    const client = new Talker(f, h)
    const watcher = new Watcher(client)
    const listener = client.listener(HERE, 0)
    f.equal("fill", client.connect(client.socket(), HERE), 0)
    const fd = client.socket(Domain.INET4, SocketType.STREAM | TypeFlag.NONBLOCK)
    watcher.watch(fd, Ready.Out | EDGE)
    watcher.look()
    f.equal("pending", client.connect(fd, HERE), NetErrno.INPROGRESS)
    watcher.tells("before admission", "")
    f.equal("room", client.accept(listener), 0)
    watcher.tells("on admission", `${fd} out`)
    watcher.tells("only once", "")
    f.isWhole(h)
  },
  "waiting connect wakes epoll once on shutdown and still reports a later admission"(f) {
    const h = new Hand(false)
    const client = new Talker(f, h)
    const watcher = new Watcher(client)
    const listener = client.listener(HERE, 0)
    f.equal("fill", client.connect(client.socket(), HERE), 0)
    const fd = client.socket(Domain.INET4, SocketType.STREAM | TypeFlag.NONBLOCK)
    f.equal("pending", client.connect(fd, HERE), NetErrno.INPROGRESS)
    watcher.watch(fd, Ready.Out | EDGE)
    watcher.tells("before cancellation", "")
    client.must("shutdown", fd, Shut.BOTH)
    watcher.tells("after cancellation", `${fd} out+err+hup`)
    watcher.tells("no second edge", "")
    f.equal("retry", client.connect(fd, HERE), NetErrno.INPROGRESS)
    f.equal("the new attempt has no old reset", client.option(fd, SocketOption.ERROR), 0)
    watcher.tells("while waiting again", "")
    f.equal("room", client.accept(listener), 0)
    watcher.tells("after the retry", `${fd} out`)
    f.isWhole(h)
  },
  "close wakes all pollers of a crowded listener"(f) {
    endCrowded(f, (server, listener) => f.equal("close", server.program.close(listener), 0))
  },
  "shutdown wakes all pollers of a crowded listener"(f) {
    endCrowded(f, (server, listener) => server.must("shutdown", listener, Shut.READ))
  },
  "TCP discards a long write after the peer shuts both directions and stays open"(f) {
    const [h, writer, peer] = two(f)
    const [one, there] = ends(writer, Domain.INET4)
    peer.must("shutdown", there, Shut.BOTH)
    const waits = onWaits(writer)
    f.equal("first write", writer.send(one, ONE, TOO_MUCH, Message.NOSIGNAL), 0)
    f.isTrue("some bytes were sent", writer.told > 0)
    f.equal("waits", waits(), 0)
    f.equal("next write", writer.send(one, ONE, 1, Message.NOSIGNAL), Errno.PIPE)
    f.equal("reset at receiver", peer.receive(there), NetErrno.CONNRESET)
    peer.receives(there, ONE, 0, 0, 1)
    f.equal("after reset", writer.net("shutdown", one, Shut.WRITE), NetErrno.NOTCONN)
    f.isWhole(h)
  },
  "TCP keeps queued bytes before a write after shutdown in two steps"(f) {
    const [h, writer, peer] = two(f)
    const [one, there] = ends(writer, Domain.INET4)
    peer.must("shutdown", there, Shut.READ)
    f.equal("early", writer.send(one, ONE, 3), 0)
    peer.must("shutdown", there, Shut.WRITE)
    f.equal("late", writer.send(one, ONE, 1), 0)
    peer.receives(there, ONE, 3, 0, 4)
    f.equal("reset", peer.receive(there), NetErrno.CONNRESET)
    f.equal("next write", writer.send(one, ONE, 1, Message.NOSIGNAL), Errno.PIPE)
    f.isWhole(h)
  },
  "TCP shutdown after a close with unread bytes preserves the reset"(f) {
    const [h, writer, peer] = two(f)
    const [one, there] = ends(writer, Domain.INET4)
    f.equal("unread", writer.send(one, ONE, 1), 0)
    f.equal("close", peer.program.close(there), 0)
    f.equal("shutdown", writer.net("shutdown", one, Shut.BOTH), NetErrno.NOTCONN)
    f.equal("pending reset", writer.receive(one), NetErrno.CONNRESET)
    f.equal("after consuming it", writer.net("shutdown", one, Shut.READ), NetErrno.NOTCONN)
    f.isWhole(h)
  },
  "TCP shutdown after a write to a closed peer preserves EPIPE"(f) {
    const [h, writer, peer] = two(f)
    const [one, there] = ends(writer, Domain.INET4)
    f.equal("close", peer.program.close(there), 0)
    f.equal("first write", writer.send(one, ONE, 1), 0)
    f.equal("shutdown", writer.net("shutdown", one, Shut.BOTH), NetErrno.NOTCONN)
    f.equal("pending error", writer.option(one, SocketOption.ERROR), Errno.PIPE)
    f.equal("after consuming it", writer.net("shutdown", one, Shut.READ), NetErrno.NOTCONN)
    f.isWhole(h)
  },
  "a late flag cannot hide the refusal of a connect waiting for backlog space"(f) {
    const [h, client, server] = two(f)
    const listener = server.listener(HERE, 1)
    for (const which of ["first", "second"])
      f.equal(which, server.connect(server.socket(), HERE), 0)
    const fd = client.socket()
    const waits = onWakes(client, () => {
      f.equal("set the flag", h.world.by.setFlags(server.program.by!, fd, FdFlag.NONBLOCK), 0)
      f.equal("close", server.program.close(listener), 0)
    })
    f.equal("blocked connect", client.connect(fd, HERE), NetErrno.CONNREFUSED)
    f.equal("waits", waits(), 1)
    f.equal("no deferred error", client.option(fd, SocketOption.ERROR), 0)
    f.equal("new connect", client.connect(fd, HERE), NetErrno.INPROGRESS)
    f.equal("deferred error", client.option(fd, SocketOption.ERROR), NetErrno.CONNREFUSED)
    f.isWhole(h)
  },
  ...ofBoth("a shutdown ends a send of another thread that waits for room", (f, domain) => {
    const [h, writer, other] = two(f)
    const [one] = ends(writer, domain)
    fill(writer, one)
    onWakes(writer, () => other.must("shutdown", one, Shut.WRITE))
    f.equal("send", writer.send(one, ONE, 1, Message.NOSIGNAL), Errno.PIPE)
    f.isWhole(h)
  }),
  "a shutdown ends a poll of another thread that waits for room"(f) {
    const [h, writer, other] = two(f)
    const [one] = ends(writer, Domain.INET4)
    fill(writer, one)
    onWakes(writer, () => other.must("shutdown", one, Shut.WRITE))
    f.equal("poll", writer.program.poll(toWrite(one)), 0)
    f.equal("what poll says", writer.program.heard, "1 out")
    f.isWhole(h)
  },
  "a send of 2 GiB and more says how much has gone, when nobody can read it any more"(f) {
    const h = new Hand(false)
    const talker = new Talker(f, h, undefined, FOUR_GIB)
    const [one, there] = ends(talker, Domain.INET4)
    f.equal("close", talker.program.close(there), 0)
    f.equal("send", talker.net("send", one, BUFFER, 2 ** 31 + 5, 0, RESULT), 0)
    f.equal("how much", talker.told, LONGEST_CALL)
    f.isWhole(h)
  },
  ...ofBoth("a poll for errors hears of a reset after the end of the bytes", (f, domain) => {
    const [h, waiter, other] = two(f)
    const [one, there] = ends(waiter, domain)
    f.equal("send", waiter.send(one, ONE), 0)
    other.must("shutdown", there, Shut.WRITE)
    onWakes(waiter, () => f.equal("close", other.program.close(there), 0))
    f.equal("poll", waiter.program.poll(forErrors(one)), 0)
    f.equal("what poll says", waiter.program.heard, "1 err+hup")
    f.isWhole(h)
  }),
  ...ofBoth("an epoll hears of a reset after the end of the bytes", (f, domain) => {
    const [h, talker, other] = two(f)
    const watcher = new Watcher(talker)
    const [one, there] = ends(talker, domain)
    f.equal("send", talker.send(one, ONE), 0)
    talker.must("shutdown", there, Shut.WRITE)
    watcher.watch(one, NOTHING | EDGE)
    watcher.tells("first", "")
    onWakes(watcher, () => f.equal("close", other.program.close(there), 0))
    watcher.waits(`${one} err+hup`)
    f.isWhole(h)
  }),
  ...ofBoth("an epoll hears of a reset by a socket that another one watches", (f, domain) => {
    // While anybody has a lock on a file, the end of one that the store has is another matter. That of a socket is not.
    for (const isLocked of [false, true]) {
      const [h, talker, other] = two(f)
      const [watcher, another] = [new Watcher(talker), new Watcher(talker)]
      const [one, there] = ends(talker, domain)
      if (isLocked) locksAll(h, h.open("/open/a", { write: true }))
      another.watch(there, Ready.In)
      watcher.watch(one, NOTHING)
      f.equal("send", talker.send(one, ONE), 0)
      talker.must("shutdown", there, Shut.WRITE)
      onWakes(watcher, () => f.equal("close", other.program.close(there), 0))
      watcher.waits(`${one} err+hup`)
      another.tells("of the one that is closed", "")
      f.isWhole(h)
    }
  }),
  ...ofBoth(
    "a socket that is watched since before its connect gets pipes of its own",
    (f, domain) => {
      const h = new Hand(false)
      const talker = new Talker(f, h)
      const watcher = new Watcher(talker)
      const listener = talker.listener(addressFor(domain))
      const [gone, there] = ends(talker, domain, inet(5001))
      watcher.watch(gone, Ready.Out | EDGE)
      talker.must("shutdown", gone, Shut.WRITE)
      f.equal("close", talker.program.close(there), 0)
      const client = talker.socket(domain)
      watcher.watch(client, Ready.Out | EDGE)
      f.equal("connect", talker.connect(client, addressFor(domain)), 0)
      f.equal("accept", talker.accept(listener), 0)
      const taken = talker.told
      fill(talker, client)
      watcher.look()
      f.equal("close of the one that nobody hears", talker.program.close(gone), 0)
      f.equal("receive", talker.receive(taken, TOO_MUCH), 0)
      watcher.tells("of room", `${client} out`)
      f.isWhole(h)
    },
  ),
  "a connect of a socket that has too many watches says so, and nothing has changed"(f) {
    const h = new Hand(false)
    const talker = new Talker(f, h)
    const listener = talker.listener(HERE)
    const client = talker.socket()
    const copies = Array.from({ length: 31 }, () => h.world.five.dup(client, 0, 0))
    const watchers = Array.from({ length: 64 }, () => new Watcher(talker))
    for (const watcher of watchers)
      for (const fd of [client, ...copies]) watcher.watch(fd, Ready.Out | EDGE)
    f.equal("connect", talker.connect(client, HERE), ENOBUFS)
    f.isWhole(h)
    // As many as a program may have.
    for (const { program, epoll } of watchers.slice(8)) f.equal("close", program.close(epoll), 0)
    f.equal("connect with fewer", talker.connect(client, HERE), 0)
    f.equal("accept", talker.accept(listener), 0)
    f.isWhole(h)
  },
  "an epoll hears that a listener of this computer was shut down"(f) {
    for (const [how, told] of [
      [Shut.READ, "in+end"],
      [Shut.BOTH, "in+hup+end"],
    ] as const) {
      const [h, talker, other] = two(f)
      const watcher = new Watcher(talker)
      const listener = talker.listener(addressFor(Domain.UNIX))
      watcher.watch(listener, Ready.In | Ready.End)
      onWakes(watcher, () => other.must("shutdown", listener, how))
      watcher.waits(`${listener} ${told}`)
      f.isWhole(h)
    }
  },
  "a watch of a local socket that has shut down hears when the other side reads"(f) {
    const [h, talker, other] = two(f)
    const watcher = new Watcher(talker)
    const [one, there] = ends(talker, Domain.UNIX)
    fill(talker, one)
    talker.must("shutdown", one, Shut.WRITE)
    watcher.watch(one, Ready.Out)
    onWakes(watcher, () => f.equal("receive", other.receive(there, TOO_MUCH), 0))
    watcher.waits(`${one} out`)
    f.isWhole(h)
  },
  ...ofBoth("a watch for room in a pipe that is gone leaves other watches alone", (f, domain) => {
    const h = new Hand(false)
    const talker = new Talker(f, h)
    const watcher = new Watcher(talker)
    const [one, there] = ends(talker, domain)
    watcher.watch(one, Ready.Out | EDGE)
    talker.must("shutdown", one, Shut.WRITE)
    f.equal("close", talker.program.close(there), 0)
    const [next, other] = ends(talker, domain, inet(5001))
    fill(talker, next)
    watcher.watch(next, Ready.Out | EDGE)
    watcher.look()
    f.equal("close of the first", talker.program.close(one), 0)
    f.equal("receive", talker.receive(other, TOO_MUCH), 0)
    watcher.tells("of room", `${next} out`)
    f.isWhole(h)
  }),
  ...ofBoth("a poll for errors hears that both sides have shut down", (f, domain) => {
    const [h, waiter, other] = two(f)
    const [one, there] = ends(waiter, domain)
    other.must("shutdown", there, Shut.WRITE)
    onWakes(waiter, () => other.must("shutdown", one, Shut.WRITE))
    f.equal("poll", waiter.program.poll(forErrors(one)), 0)
    f.equal("what poll says", waiter.program.heard, "1 hup")
    f.isWhole(h)
  }),
  "a send that waits hears of the reset of a local connection, and the next one that it is broken"(
    f,
  ) {
    const [h, writer, other] = two(f)
    for (const [bytes, errno] of [
      [1, NetErrno.CONNRESET],
      [TOO_MUCH, 0],
    ] as const) {
      const [one, there] = ends(writer, Domain.UNIX)
      if (errno !== 0) fill(writer, one)
      onWakes(writer, () => f.equal("close", other.program.close(there), 0))
      f.equal(`send of ${bytes}`, writer.send(one, ONE, bytes, Message.NOSIGNAL), errno)
      const next = writer.send(one, ONE, 1, Message.NOSIGNAL)
      f.equal(`the next one after ${bytes}`, next, Errno.PIPE)
      f.equal(`the error after ${bytes}`, writer.option(one, SocketOption.ERROR), 0)
    }
    f.isWhole(h)
  },
  "a program that asks for an address says where it goes, and how much room there is"(f) {
    const h = new Hand(false)
    const talker = new Talker(f, h)
    const { place, view } = talker.program
    const fd = talker.listener(HERE)
    const asks = (name: "getsockname" | "getpeername", of: number, at: number, room: number) => {
      putRoom(place.memory!, room)
      return talker.net(name, of, at, LENGTH)
    }
    f.equal("no place", asks("getsockname", fd, 0, ADDRESS_ROOM), Errno.FAULT)
    f.equal("the room after that", view.getUint32(LENGTH, true), ADDRESS_ROOM)
    f.equal("no place for the length", talker.net("getsockname", fd, ADDRESS, 0), Errno.FAULT)
    f.equal("neither", talker.net("getsockname", fd, 0, 0), Errno.FAULT)
    f.equal("no place and no room", asks("getsockname", fd, 0, 0), 0)
    f.equal("how long it is", view.getUint32(LENGTH, true), HERE.length)
    f.equal("of nobody", asks("getpeername", fd, 0, ADDRESS_ROOM), NetErrno.NOTCONN)
    f.equal("of no socket", asks("getsockname", 77, 0, ADDRESS_ROOM), Errno.BADF)
    f.isWhole(h)
  },
  "a local socket that doesn't read any more ends the sends of the other side"(f) {
    const [h, writer, other] = two(f)
    const [one, there] = ends(writer, Domain.UNIX)
    f.equal("send", writer.send(one, ONE), 0)
    onWakes(writer, () => other.must("shutdown", there, Shut.READ))
    const sent = writer.send(one, ONE, TOO_MUCH, Message.NOSIGNAL)
    f.equal("a send that has a part out", sent, 0)
    f.equal("a send", writer.send(one, ONE, 1, Message.NOSIGNAL), Errno.PIPE)
    other.receives(there, ONE, 100)
    onWakes(writer, () => other.must("shutdown", there, Shut.WRITE))
    f.equal("poll", writer.program.poll(forErrors(one)), 0)
    f.equal("what poll says", writer.program.heard, "1 hup")
    f.isWhole(h)
  },
  "a poll for errors hears that nobody reads what a local socket sends, and nobody sends to it"(f) {
    const [h, waiter, other] = two(f)
    const [one, there] = ends(waiter, Domain.UNIX)
    other.must("shutdown", there, Shut.WRITE)
    onWakes(waiter, () => other.must("shutdown", there, Shut.READ))
    f.equal("poll", waiter.program.poll(forErrors(one)), 0)
    f.equal("what poll says", waiter.program.heard, "1 hup")
    f.isWhole(h)
  },
  "a poll for room of a local socket that has shut down hears when the other side reads"(f) {
    const [h, writer, other] = two(f)
    const [one, there] = ends(writer, Domain.UNIX)
    fill(writer, one)
    writer.must("shutdown", one, Shut.WRITE)
    onWakes(writer, () => f.equal("receive", other.receive(there, TOO_MUCH), 0))
    f.equal("poll", writer.program.poll(toWrite(one)), 0)
    f.equal("what poll says", writer.program.heard, "1 out")
    f.isWhole(h)
  },
  "a time limit that comes while a receive waits doesn't let every handler end it"(f) {
    const [h, reader, writer] = two(f)
    const [one, other] = reader.pair()
    const handled = handles(reader, Signal.INT, RAN_AND_RESTARTS)
    onWaits(
      reader,
      () => writer.limit(one, SocketOption.RCVTIMEO, LONG_MS),
      () => interrupt(h),
      () => f.equal("send", writer.send(other, ONE), 0),
    )
    reader.receives(one, ONE, 100)
    f.equal("handlers that ran", handled(), 1)
    f.isWhole(h)
  },
  "a datagram that nobody takes ends a receive and a poll of another thread"(f) {
    const [h, waiter, other] = two(f)
    const fd = waiter.socket(Domain.INET4, SocketType.DGRAM)
    f.equal("connect", waiter.connect(fd, HERE), 0)
    const sends = (): void => f.equal("send", other.send(fd, ONE), 0)
    onWakes(waiter, sends)
    f.equal("receive", waiter.receive(fd), NetErrno.CONNREFUSED)
    onWakes(waiter, sends)
    f.equal("poll", waiter.program.poll(forErrors(fd)), 0)
    f.equal("what poll says", waiter.program.heard, "1 err")
    f.isWhole(h)
  },
  ...ofBoth("a shutdown of a listener ends an accept and a poll of another thread", (f, domain) => {
    const [h, server, other] = two(f)
    const address = addressFor(domain)
    const [listener, polled] = [server.listener(address), server.listener(otherFor(domain))]
    onWakes(server, () => other.must("shutdown", listener, Shut.READ))
    f.equal("accept", server.accept(listener), Errno.INVAL)
    f.equal("the next accept", server.accept(listener), Errno.INVAL)
    f.equal("connect", server.connect(server.socket(domain), address), NetErrno.CONNREFUSED)
    onWakes(server, () => other.must("shutdown", polled, Shut.READ))
    f.equal("poll", server.program.poll(toRead(polled)), 0)
    f.equal("what poll says", server.program.heard, domain === Domain.UNIX ? "1 in" : "1 hup")
    f.isWhole(h)
  }),
  "a second shutdown fails only when both sides of the internet are over"(f) {
    const h = new Hand(false)
    const talker = new Talker(f, h)
    const isShutTwice = (domain: Domain, port: number, end: (fd: number) => void): void => {
      const [one, there] = ends(talker, domain, inet(port))
      const errno = domain === Domain.UNIX ? 0 : NetErrno.NOTCONN
      f.equal("send", talker.send(there, ONE), 0)
      talker.must("shutdown", one, Shut.WRITE)
      f.equal("shutdown of one side again", talker.net("shutdown", one, Shut.WRITE), 0)
      end(there)
      for (const how of [Shut.WRITE, Shut.READ, Shut.BOTH])
        f.equal(`${domain}, ${port}, shutdown ${how}`, talker.net("shutdown", one, how), errno)
      talker.receives(one, ONE, 100)
    }
    for (const [domain] of KINDS) {
      isShutTwice(domain, 1, (fd) => talker.must("shutdown", fd, Shut.WRITE))
      isShutTwice(domain, 2, (fd) => f.equal("close", talker.program.close(fd), 0))
    }
    f.isWhole(h)
  },
  "a listener of this computer connects to nobody, and a new socket there receives nothing"(f) {
    const h = new Hand(false)
    const talker = new Talker(f, h)
    const address = addressFor(Domain.UNIX)
    f.equal("connect", talker.connect(talker.listener(address), address), Errno.INVAL)
    f.equal("receive", talker.receive(talker.socket(Domain.UNIX)), Errno.INVAL)
    f.isWhole(h)
  },
  "a listener of the internet that was shut down is as before its listen"(f) {
    const h = new Hand(false)
    const talker = new Talker(f, h)
    const listener = talker.listener(HERE, 4)
    const client = talker.socket()
    f.equal("connect", talker.connect(client, HERE), 0)
    talker.must("shutdown", listener, Shut.WRITE)
    f.equal("poll after a shutdown for writing", talker.program.poll(toRead(listener)), 0)
    f.equal("what that says", talker.program.heard, "1 in")
    const { words } = h.world
    const before = words[NETWORK_BASE + Network.Listeners]!
    talker.must("shutdown", listener, Shut.READ)
    f.equal("how often the page heard", words[NETWORK_BASE + Network.Listeners]! - before, 1)
    f.equal("the client that waited", talker.receive(client), NetErrno.CONNRESET)
    f.equal("shutdown again", talker.net("shutdown", listener, Shut.READ), NetErrno.NOTCONN)
    f.equal("SO_ACCEPTCONN", talker.option(listener, SocketOption.ACCEPTCONN), 0)
    f.equal("its port", talker.name(listener, "getsockname"), HERE.join())
    // It has room for one.
    talker.must("listen", listener, 0)
    f.equal("connect to the new listener", talker.connect(talker.socket(), HERE), 0)
    f.equal("accept", talker.accept(listener), 0)
    f.isWhole(h)
  },
  "an accept that may not wait says so at a listener of this computer that was shut down"(f) {
    const h = new Hand(false)
    const talker = new Talker(f, h)
    const quick = talker.socket(Domain.UNIX, SocketType.STREAM | TypeFlag.NONBLOCK)
    talker.bind(quick, addressFor(Domain.UNIX))
    talker.must("listen", quick, 4)
    talker.must("shutdown", quick, Shut.READ)
    f.equal("accept", talker.accept(quick), Errno.AGAIN)
    f.equal("poll for its end", talker.program.poll(forEnd(quick)), 0)
    f.equal("what that says", talker.program.heard, "1 end")
    f.isWhole(h)
  },
  "a listener of this computer that was shut down keeps those who wait"(f) {
    const h = new Hand(false)
    const talker = new Talker(f, h)
    const address = addressFor(Domain.UNIX)
    const listener = talker.listener(address, 4)
    const [client, late] = [talker.socket(Domain.UNIX), talker.socket(Domain.UNIX)]
    f.equal("connect", talker.connect(client, address), 0)
    talker.must("shutdown", listener, Shut.BOTH)
    f.equal("poll for errors", talker.program.poll(forErrors(listener)), 0)
    f.equal("what that says", talker.program.heard, "1 hup")
    f.equal("accept", talker.accept(listener), 0)
    const taken = talker.told
    f.equal("send", talker.send(client, ONE), 0)
    talker.receives(taken, ONE, 100)
    f.equal("accept once nobody waits", talker.accept(listener), Errno.INVAL)
    f.equal("SO_ACCEPTCONN", talker.option(listener, SocketOption.ACCEPTCONN), 1)
    talker.must("listen", listener, 4)
    f.equal("connect after another listen", talker.connect(late, address), NetErrno.CONNREFUSED)
    f.isWhole(h)
  },
  "two sockets have one port only when both share it and neither listens"(f) {
    for (const [first, second] of [
      [false, false],
      [false, true],
      [true, false],
      [true, true],
    ] as const) {
      const h = new Hand(false)
      const talker = new Talker(f, h)
      const [one, other] = [talker.socket(), talker.socket()]
      share(talker, one, first)
      share(talker, other, second)
      talker.bind(one, HERE)
      const want = first && second ? 0 : NetErrno.ADDRINUSE
      f.equal(`bind with ${first} and ${second}`, bindAgain(talker, other), want)
      f.isWhole(h)
    }
    const h = new Hand(false)
    const talker = new Talker(f, h)
    const [first] = atOnePort(talker)
    const third = talker.socket()
    share(talker, third)
    f.equal("listen", listen(talker, first), 0)
    f.equal("bind beside a listener", bindAgain(talker, third), NetErrno.ADDRINUSE)
    f.equal("close of the listener", talker.program.close(first), 0)
    f.equal("bind after that", bindAgain(talker, third), 0)
    f.isWhole(h)
  },
  "nobody listens at a port where somebody else does"(f) {
    const h = new Hand(false)
    const talker = new Talker(f, h)
    const [first, second] = atOnePort(talker)
    const six = talker.socket(Domain.INET6)
    turn(talker, six, OptionLevel.IPV6, IPV6_V6ONLY, true)
    talker.bind(six, inet6(PORT, []))
    f.equal("listen of the other family", listen(talker, six), 0)
    f.equal("listen of the second", listen(talker, second), 0)
    f.equal("listen of the first", listen(talker, first), NetErrno.ADDRINUSE)
    f.equal("SO_ACCEPTCONN of that", talker.option(first, SocketOption.ACCEPTCONN), 0)
    f.equal("its port", talker.name(first, "getsockname"), HERE.join())
    share(talker, first, false)
    f.equal("another listen of the second, which looks at nobody", listen(talker, second), 0)
    f.equal("close of the second", talker.program.close(second), 0)
    f.equal("listen of the first after that", listen(talker, first), 0)
    f.isWhole(h)
  },
  "the first of two at a port may listen, when both share it"(f) {
    const h = new Hand(false)
    const talker = new Talker(f, h)
    const [first, second] = atOnePort(talker)
    for (const fd of [first, second]) {
      share(talker, fd, false)
      f.equal("listen when one of them doesn't", listen(talker, first), NetErrno.ADDRINUSE)
      share(talker, fd)
    }
    f.equal("listen of the first", listen(talker, first), 0)
    f.equal("listen of the second", listen(talker, second), NetErrno.ADDRINUSE)
    f.isWhole(h)
  },
  "a listener that was shut down listens again only beside connections that share its port"(f) {
    const h = new Hand(false)
    const talker = new Talker(f, h)
    const listener = talker.listener(HERE)
    f.equal("connect", talker.connect(talker.socket(), HERE), 0)
    f.equal("accept", talker.accept(listener), 0)
    const taken = talker.told
    talker.must("shutdown", listener, Shut.READ)
    f.equal("listen", listen(talker, listener), NetErrno.ADDRINUSE)
    for (const fd of [listener, taken]) share(talker, fd)
    f.equal("listen when both share it", listen(talker, listener), 0)
    f.isWhole(h)
  },
  "a connect finds who listens at a port that somebody else has too"(f) {
    const h = new Hand(false)
    const talker = new Talker(f, h)
    const [, second] = atOnePort(talker)
    const client = talker.socket()
    f.equal("connect before anybody listens", talker.connect(client, HERE), NetErrno.CONNREFUSED)
    f.equal("listen", listen(talker, second), 0)
    f.equal("connect", talker.connect(client, HERE), 0)
    f.equal("accept", talker.accept(second), 0)
    f.isWhole(h)
  },
  "SO_REUSEADDR shares no name of a local socket"(f) {
    const h = new Hand(false)
    const talker = new Talker(f, h)
    const [there, name] = [addressFor(Domain.UNIX), otherFor(Domain.UNIX)]
    talker.listener(there)
    const [client, other] = [talker.socket(Domain.UNIX), talker.socket(Domain.UNIX)]
    for (const fd of [client, other]) share(talker, fd)
    talker.bind(client, name)
    f.equal("connect", talker.connect(client, there), 0)
    f.equal("bind", bindAgain(talker, other, name), NetErrno.ADDRINUSE)
    f.isWhole(h)
  },
}
