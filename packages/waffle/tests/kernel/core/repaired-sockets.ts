/** The cases of `repaired.ts` about sockets: who hears of a change, and what a call says that others have ended. */
import { Hand } from "../../../../../lab/combined/core/cases.ts"
import {
  IPV6_V6ONLY,
  Message,
  OptionLevel,
  SocketOption,
  TypeFlag,
} from "../../../kernel/abi/socket-wire.ts"
import { Ready } from "../../../kernel/core-ts/combined/kernel/kernel.ts"
import { Ctl, EpollBit } from "../../../kernel/core-ts/terminals/kernel/epoll.ts"
import { Network, NETWORK_BASE } from "../../../kernel/core-ts/terminals/kernel/rows.ts"
import {
  Domain,
  NetErrno,
  Shut,
  SocketType,
} from "../../../kernel/core-ts/terminals/kernel/sockets.ts"
import { Errno, Signal } from "../core.ts"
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
import { handles, interrupt, onWaits, onWakes, Talker, two } from "./talker.ts"
import { Watching } from "./watching.ts"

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

export const socketCases: Cases = {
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
    const h = new Hand(false)
    const talker = new Talker(f, h)
    const watching = new Watching(h)
    const [one, there] = ends(talker, domain)
    f.equal("send", talker.send(one, ONE), 0)
    talker.must("shutdown", there, Shut.WRITE)
    const epoll = watching.create()
    const errors = Ready.Err | Ready.Hup
    watching.control(epoll, Ctl.ADD, one, errors | EpollBit.ET)
    f.equal("what it tells first", watching.told(epoll).join(), "")
    f.equal("close", talker.program.close(there), 0)
    f.equal("what it tells then", watching.told(epoll).join(), `${errors},${one}`)
    f.isWhole(h)
  }),
  ...ofBoth("a watch for room in a pipe that is gone leaves other watches alone", (f, domain) => {
    const h = new Hand(false)
    const talker = new Talker(f, h)
    const watching = new Watching(h)
    const [one, there] = ends(talker, domain)
    const epoll = watching.create()
    watching.control(epoll, Ctl.ADD, one, Ready.Out | EpollBit.ET)
    talker.must("shutdown", one, Shut.WRITE)
    f.equal("close", talker.program.close(there), 0)
    const [next, other] = ends(talker, domain, inet(5001))
    fill(talker, next)
    watching.control(epoll, Ctl.ADD, next, Ready.Out | EpollBit.ET)
    watching.told(epoll)
    f.equal("close of the first", talker.program.close(one), 0)
    f.equal("receive", talker.receive(other, TOO_MUCH), 0)
    f.equal("what the epoll tells", watching.told(epoll).join(), `${Ready.Out},${next}`)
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
