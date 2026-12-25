/**
 * What sockets do as on Linux, where the core in TypeScript has a fault that nobody repairs any more. So on that core as many checks
 * of each case have to fail as `FAULTS` says, which shows that they can see the fault.
 * In a process of its own: `LAB_CORE=rust bun packages/waffle/tests/kernel/core/like-linux.ts [CASE...]`.
 */
import { Hand } from "../../../../../lab/combined/core/cases.ts"
import {
  IPV6_V6ONLY,
  LINGER_BYTES,
  Message,
  NO_DOMAIN,
  OptionLevel,
  SocketOption,
  TCP_NODELAY,
  TypeFlag,
} from "../../../kernel/abi/socket-wire.ts"
import { ENOPROTOOPT, ENXIO, Open } from "../../../kernel/core-ts/abi/wire.ts"
import { Ctl } from "../../../kernel/core-ts/terminals/kernel/epoll.ts"
import {
  Domain,
  NetErrno,
  Shut,
  SocketType,
} from "../../../kernel/core-ts/terminals/kernel/sockets.ts"
import { Errno, P, Signal } from "../core.ts"
import { Core, coreNamed } from "./builds.ts"
import { coreFile } from "./files.ts"
import { type Case, type Cases, Findings, runCases } from "./findings.ts"
import { Asleep, BUFFER } from "./program.ts"
import {
  inet,
  inet6,
  LENGTH,
  putAddress,
  putRoom,
  type SocketName,
  unix,
  VALUE,
} from "./socket-steps.ts"
import { socketsOf } from "./sockets.ts"
import { handles, isInRust, onWaits, onWakes, Talker, two } from "./talker.ts"
import { chooseCore } from "./version.ts"
import { Watching } from "./watching.ts"

const [PORT, OTHER_PORT] = [5000, 5001] as const
const HERE = inet(PORT)
const ONE = 0x4f
const PATH = "/open/name"
const PIPE_BYTES = 65536
/** What a handler says when it has run. */
const RAN = 1
/** The users of the test's world: the owner of the files, and somebody else. */
const [OWNER, STRANGER] = [1, 3] as const
const pathOf = (...bytes: readonly number[]): Uint8Array =>
  Uint8Array.of(Domain.UNIX, ...new TextEncoder().encode("/open/"), ...bytes)
const [READ, READ_WRITE] = [0x2, 0x42] as const
/** The end of `::ffff:127.0.0.1`. */
const MAPPED = [0xff, 0xff, 127, 0, 0, 1] as const
const LIMIT_MS = 20
/** A call with a time limit looks at the clock each time that it wakes, and here nothing else wakes it. */
const MANY = 1_000_000
function bindErrno(talker: Talker, fd: number, address: Uint8Array): number | undefined {
  return talker.net("bind", fd, ...putAddress(talker.program.place.memory!, address))
}
function sharesPort(talker: Talker, fd: number): void {
  talker.program.view.setInt32(VALUE, 1, true)
  talker.must("setsockopt", fd, OptionLevel.SOCKET, SocketOption.REUSEADDR, VALUE, 4)
}

/** A socket for IPv6 alone at a port, which leaves the same port for IPv4 to others. */
function aloneAt(talker: Talker, type: SocketType): number {
  const fd = talker.socket(Domain.INET6, type)
  talker.program.view.setInt32(VALUE, 1, true)
  talker.must("setsockopt", fd, OptionLevel.IPV6, IPV6_V6ONLY, VALUE, 4)
  talker.bind(fd, inet6(PORT, []))
  return fd
}

/** A listener and a client that both have a name. The last call told the socket that was taken. */
function connected(talker: Talker): {
  readonly listener: number
  readonly client: number
  readonly there: Uint8Array
  readonly here: Uint8Array
} {
  const [there, here] = [unix("\0there"), unix("\0here")]
  const listener = talker.listener(there)
  const client = talker.socket(Domain.UNIX)
  talker.bind(client, here)
  talker.f.equal("connect", talker.connect(client, there), 0)
  talker.f.equal("accept", talker.accept(listener), 0)
  return { listener, client, there, here }
}

type Ends = readonly [here: number, there: number]
/** A connection of `client` with `server`, which are threads of one process. */
function connection(client: Talker, server: Talker, domain: Domain): Ends {
  if (domain === Domain.UNIX) return client.pair()
  const listener = server.listener(HERE)
  const here = client.socket(domain)
  client.f.equal("connect", client.connect(here, HERE), 0)
  client.f.equal("accept", server.accept(listener), 0)
  return [here, server.told]
}
interface Cut {
  readonly domain: Domain
  /** The call that it makes. */
  readonly by: SocketName
  readonly leave: (server: Talker, ends: Ends) => void
}
/** How a connection ends while somebody waits to send the rest of a write. */
const CUTS: Readonly<Record<string, Cut>> = {
  "TCP, the other side shuts and closes with unread bytes": {
    domain: Domain.INET4,
    by: "shutdown",
    leave(server, [, there]) {
      server.must("shutdown", there, Shut.WRITE)
      server.program.close(there)
    },
  },
  "TCP, another thread shuts this side": {
    domain: Domain.INET4,
    by: "shutdown",
    leave: (server, [here]) => server.must("shutdown", here, Shut.WRITE),
  },
  "a local connection, the other side shuts its reading": {
    domain: Domain.UNIX,
    by: "shutdown",
    leave: (server, [, there]) => server.must("shutdown", there, Shut.READ),
  },
  "a local connection, the other side reads everything and closes": {
    domain: Domain.UNIX,
    by: "recvfrom",
    leave(server, [, there]) {
      server.receives(there, ONE, PIPE_BYTES)
      server.program.close(there)
    },
  },
}

const cases = {
  "a path keeps bytes that are no text"(f) {
    const h = new Hand(false)
    const talker = new Talker(f, h)
    const paths = [pathOf(0xff), pathOf(0xfe)]
    const listeners = paths.map((path) => talker.listener(path))
    const clients = paths.map((path) => {
      const client = talker.socket(Domain.UNIX)
      f.equal("connect", talker.connect(client, path), 0)
      return client
    })
    listeners.forEach((listener, i) => {
      f.equal("accept", talker.accept(listener), 0)
      f.equal("send", talker.send(talker.told, ONE + i), 0)
      talker.receives(clients[i]!, ONE + i, 100)
    })
    f.isWhole(h)
    isInRust(f, h, "bind", "connect")
  },
  "a connect needs the right to write to the file of the socket"(f) {
    const h = new Hand(false).as(OWNER)
    const talker = new Talker(f, h)
    talker.listener(unix(PATH), 4)
    for (const [mode, user, errno] of [
      [0o755, OWNER, 0],
      [0o755, STRANGER, Errno.ACCES],
      [0o722, STRANGER, 0],
      [0o555, OWNER, Errno.ACCES],
    ] as const) {
      h.chmod(PATH, mode)
      h.as(user)
      const client = talker.socket(Domain.UNIX)
      f.equal(
        `connect of ${user} with ${mode.toString(8)}`,
        talker.connect(client, unix(PATH)),
        errno,
      )
      h.as(OWNER)
    }
    f.isWhole(h)
    isInRust(f, h, "connect")
  },
  "a path is the wrong kind of address for a socket of the internet, whatever is there"(f) {
    const h = new Hand(false)
    const talker = new Talker(f, h)
    const fd = talker.socket()
    for (const path of [unix("/open"), unix("/none/name")]) {
      f.equal("bind", bindErrno(talker, fd, path), NetErrno.AFNOSUPPORT)
      f.equal("connect", talker.connect(fd, path), NetErrno.AFNOSUPPORT)
    }
    f.isWhole(h)
    isInRust(f, h, "bind", "connect")
  },
  "a connection keeps the port that its side has"(f) {
    const h = new Hand(false)
    const talker = new Talker(f, h)
    const listener = talker.listener(HERE)
    const client = talker.socket()
    talker.bind(client, inet(OTHER_PORT))
    f.equal("connect", talker.connect(client, HERE), 0)
    f.equal("accept", talker.accept(listener), 0)
    const taken = talker.told
    const another = talker.socket()
    f.equal(
      "the port of the client",
      bindErrno(talker, another, inet(OTHER_PORT)),
      NetErrno.ADDRINUSE,
    )
    talker.must("shutdown", client, 1)
    f.equal("after its end", bindErrno(talker, another, inet(OTHER_PORT)), NetErrno.ADDRINUSE)
    talker.program.close(client)
    f.equal("once it is closed", bindErrno(talker, another, inet(OTHER_PORT)), 0)
    talker.program.close(listener)
    f.equal(
      "the port of the one that was taken",
      bindErrno(talker, talker.socket(), HERE),
      NetErrno.ADDRINUSE,
    )
    talker.program.close(taken)
    f.equal("once that is closed", bindErrno(talker, talker.socket(), HERE), 0)
    f.isWhole(h)
    isInRust(f, h, "bind", "connect")
  },
  "a server begins anew beside its old connections when it says so"(f) {
    const h = new Hand(false)
    const talker = new Talker(f, h)
    const listener = talker.socket()
    sharesPort(talker, listener)
    talker.bind(listener, HERE)
    talker.must("listen", listener, 1)
    f.equal("connect", talker.connect(talker.socket(), HERE), 0)
    f.equal("accept", talker.accept(listener), 0)
    const next = talker.socket()
    sharesPort(talker, next)
    f.equal("while the old one listens", bindErrno(talker, next, HERE), NetErrno.ADDRINUSE)
    talker.program.close(listener)
    f.equal("one that doesn't say so", bindErrno(talker, talker.socket(), HERE), NetErrno.ADDRINUSE)
    f.equal("one that does", bindErrno(talker, next, HERE), 0)
    f.isWhole(h)
  },
  "a connection keeps the name that its side has, and one that was taken has none of its own"(f) {
    const h = new Hand(false)
    const talker = new Talker(f, h)
    const { listener, there, here } = connected(talker)
    f.equal(
      "the name of the client",
      bindErrno(talker, talker.socket(Domain.UNIX), here),
      NetErrno.ADDRINUSE,
    )
    talker.program.close(listener)
    f.equal("the name of the listener", bindErrno(talker, talker.socket(Domain.UNIX), there), 0)
    f.isWhole(h)
  },
  "a queue takes one connection more than its listener asks for"(f) {
    const h = new Hand(false)
    const talker = new Talker(f, h)
    for (const [backlog, most] of [
      [0, 1],
      [1, 2],
      [3, 4],
    ] as const) {
      const name = unix(`\0takes ${most}`)
      talker.listener(name, backlog)
      const comes = (): number | undefined => {
        const client = talker.socket(Domain.UNIX, SocketType.STREAM | TypeFlag.NONBLOCK)
        return talker.connect(client, name)
      }
      for (let i = 0; i < most; i++) f.equal(`${backlog}: connection ${i}`, comes(), 0)
      f.equal(`${backlog}: one more`, comes(), Errno.AGAIN)
    }
    f.isWhole(h)
    isInRust(f, h, "listen", "connect")
  },
  "a longer queue lets one in that waits"(f) {
    const [h, client, server] = two(f)
    const listener = server.listener(HERE, 0)
    f.equal("the one that has room", client.connect(client.socket(), HERE), 0)
    onWakes(client, () => server.must("listen", listener, 4))
    f.equal("one that waits", client.connect(client.socket(), HERE), 0)
    f.isWhole(h)
  },
  "a call waits as long as its socket said when the wait began"(f) {
    const h = new Hand(false)
    const talker = new Talker(f, h)
    const [one, other] = talker.pair()
    talker.limit(one, SocketOption.RCVTIMEO, LIMIT_MS)
    let waits = 0
    talker.program.onPark = () => {
      if (waits++ === 0) talker.limit(one, SocketOption.RCVTIMEO, 0)
      if (waits > MANY) throw new Asleep("it waits on")
    }
    f.equal("a limit that is taken back", talker.receive(one), Errno.AGAIN)
    onWaits(
      talker,
      () => talker.limit(one, SocketOption.RCVTIMEO, LIMIT_MS),
      () => Bun.sleepSync(2 * LIMIT_MS),
      () => f.equal("send", talker.send(other, ONE), 0),
    )
    talker.receives(one, ONE, 100)
    f.isWhole(h)
  },
  "a call after a part of a send hears of the reset, and the next one of the broken connection"(f) {
    const [h, client, server] = two(f)
    const listener = server.listener(HERE)
    const fd = client.socket()
    f.equal("connect", client.connect(fd, HERE), 0)
    f.equal("accept", server.accept(listener), 0)
    const taken = server.told
    onWakes(client, () => server.program.close(taken))
    f.equal("send", client.send(fd, ONE, 100_000, Message.NOSIGNAL), 0)
    f.equal("how much went", client.told, 65_536)
    f.equal("the next one", client.send(fd, ONE, 1, Message.NOSIGNAL), NetErrno.CONNRESET)
    f.equal("the one after that", client.send(fd, ONE, 1, Message.NOSIGNAL), Errno.PIPE)
    f.isWhole(h)
  },
  "a call for another kind of socket says why it can't be"(f) {
    const h = new Hand(false)
    const talker = new Talker(f, h)
    const [listener, local, lone] = [
      talker.listener(HERE),
      talker.listener(unix("\0local")),
      talker.socket(Domain.UNIX),
    ]
    f.equal("connect of a listener", talker.connect(listener, HERE), NetErrno.ISCONN)
    f.equal("receive of a listener", talker.receive(listener), NetErrno.NOTCONN)
    f.equal("receive of a local listener", talker.receive(local), Errno.INVAL)
    f.equal("listen without a name", talker.net("listen", lone, 1), Errno.INVAL)
    f.equal("shutdown before a connection", talker.net("shutdown", lone, 1), 0)
    f.isWhole(h)
    isInRust(f, h, "listen", "shutdown", "connect")
  },
  "nobody opens the file of a socket"(f) {
    const h = new Hand(false)
    const talker = new Talker(f, h)
    talker.listener(unix(PATH))
    for (const [flags, rights] of [
      [0, READ],
      [0, READ_WRITE],
      [Open.CREAT, READ_WRITE],
      [Open.TRUNC, READ_WRITE],
    ] as const) {
      const errno = talker.program.open(PATH, rights, 0, flags)
      f.equal(`open with ${flags} and ${rights}`, errno, ENXIO)
    }
    f.isWhole(h)
  },
  "each side of a local connection knows the name of the other"(f) {
    const h = new Hand(false)
    const talker = new Talker(f, h)
    const { client, there, here } = connected(talker)
    f.equal("who came", talker.address, here.join())
    f.equal("the name of the client", talker.name(talker.told, "getpeername"), here.join())
    f.equal("the name of the server", talker.name(client, "getpeername"), there.join())
    f.isWhole(h)
    isInRust(f, h, "getpeername", "accept4")
  },
  "SO_LINGER is told as it was set"(f) {
    const h = new Hand(false)
    const talker = new Talker(f, h)
    const { view, place } = talker.program
    const listener = talker.listener(HERE)
    const lingers = (fd: number): string => {
      putRoom(place.memory!, LINGER_BYTES)
      talker.must("getsockopt", fd, OptionLevel.SOCKET, SocketOption.LINGER, VALUE, LENGTH)
      return `${view.getInt32(VALUE, true)} ${view.getInt32(VALUE + 4, true)}`
    }
    f.equal("a new one", lingers(listener), "0 0")
    for (const seconds of [7, 0]) {
      view.setInt32(VALUE, 1, true)
      view.setInt32(VALUE + 4, seconds, true)
      talker.must(
        "setsockopt",
        listener,
        OptionLevel.SOCKET,
        SocketOption.LINGER,
        VALUE,
        LINGER_BYTES,
      )
      f.equal(`${seconds} seconds`, lingers(listener), `1 ${seconds}`)
    }
    f.equal("connect", talker.connect(talker.socket(), HERE), 0)
    f.equal("accept", talker.accept(listener), 0)
    f.equal("one that was taken", lingers(talker.told), "1 0")
    f.isWhole(h)
    isInRust(f, h, "getsockopt", "setsockopt")
  },
  "an option is cut to the room that there is"(f) {
    const h = new Hand(false)
    const talker = new Talker(f, h)
    const { view, place } = talker.program
    const fd = talker.socket(Domain.INET6)
    for (const room of [0, 1, 2, 3]) {
      view.setUint32(VALUE, 0xeeeeeeee, true)
      putRoom(place.memory!, room)
      talker.must("getsockopt", fd, OptionLevel.SOCKET, SocketOption.DOMAIN, VALUE, LENGTH)
      f.equal(`room for ${room}`, view.getUint32(LENGTH, true), room)
      const whole = 0xeeeeeeee
      const mask = 2 ** (8 * room) - 1
      f.equal(
        `what came into ${room}`,
        view.getUint32(VALUE, true),
        whole - (whole & mask) + (Domain.INET6 & mask),
      )
    }
    f.isWhole(h)
    isInRust(f, h, "getsockopt")
  },
  "a socket has neither the addresses nor the options of another family"(f) {
    const h = new Hand(false)
    const talker = new Talker(f, h)
    const [four, six, local] = [Domain.INET4, Domain.INET6, Domain.UNIX].map((domain) =>
      talker.socket(domain),
    ) as [number, number, number]
    const datagrams = talker.socket(Domain.INET4, SocketType.DGRAM)
    const { IPV6, TCP } = OptionLevel
    f.equal("connect to IPv6", talker.connect(four, inet6(PORT)), NetErrno.AFNOSUPPORT)
    f.equal("bind to IPv6", bindErrno(talker, four, inet6(PORT)), NetErrno.AFNOSUPPORT)
    f.equal("a datagram to IPv6", talker.sendTo(datagrams, inet6(PORT), ONE), NetErrno.AFNOSUPPORT)
    f.equal(
      "a datagram to a local address",
      talker.sendTo(datagrams, unix("\0there"), ONE),
      NetErrno.AFNOSUPPORT,
    )
    type Asks = (fd: number, level: OptionLevel, name: number) => number | undefined
    const get: Asks = (fd, level, name) => {
      putRoom(talker.program.place.memory!, 4)
      return talker.net("getsockopt", fd, level, name, VALUE, LENGTH)
    }
    const set: Asks = (fd, level, name) => {
      talker.program.view.setInt32(VALUE, 1, true)
      return talker.net("setsockopt", fd, level, name, VALUE, 4)
    }
    for (const [what, ask] of Object.entries({ get, set })) {
      const says = (kind: string, said: number | undefined, errno: number): void =>
        f.equal(`${what} ${kind}`, said, errno)
      says("TCP_NODELAY of a local one", ask(local, TCP, TCP_NODELAY), NetErrno.OPNOTSUPP)
      says("TCP_NODELAY for datagrams", ask(datagrams, TCP, TCP_NODELAY), ENOPROTOOPT)
      says("IPV6_V6ONLY of IPv4", ask(four, IPV6, IPV6_V6ONLY), ENOPROTOOPT)
      says("IPV6_V6ONLY of IPv6", ask(six, IPV6, IPV6_V6ONLY), 0)
    }
    f.isWhole(h)
    isInRust(f, h, "bind", "connect", "sendto", "getsockopt", "setsockopt")
  },
  "a listener for IPv6 alone leaves IPv4 and its port to others"(f) {
    const h = new Hand(false)
    const talker = new Talker(f, h)
    const only = (fd: number, on: number): number | undefined => {
      talker.program.view.setInt32(VALUE, on, true)
      return talker.net("setsockopt", fd, OptionLevel.IPV6, IPV6_V6ONLY, VALUE, 4)
    }
    const listener = talker.socket(Domain.INET6)
    f.equal("IPV6_V6ONLY", only(listener, 1), 0)
    talker.bind(listener, inet6(PORT, []))
    talker.must("listen", listener, 4)
    f.equal("IPV6_V6ONLY after a bind", only(listener, 0), Errno.INVAL)
    f.equal("IPv4", talker.connect(talker.socket(), HERE), NetErrno.CONNREFUSED)
    f.equal(
      "the same from IPv6",
      talker.connect(talker.socket(Domain.INET6), inet6(PORT, MAPPED)),
      NetErrno.CONNREFUSED,
    )
    f.equal("IPv6", talker.connect(talker.socket(Domain.INET6), inet6(PORT)), 0)
    const alone = talker.socket(Domain.INET6)
    f.equal("IPV6_V6ONLY of a client", only(alone, 1), 0)
    f.equal("its way to IPv4", talker.connect(alone, inet6(PORT, MAPPED)), NetErrno.NETUNREACH)
    f.equal(
      "another one for IPv6",
      bindErrno(talker, talker.socket(Domain.INET6), inet6(PORT)),
      NetErrno.ADDRINUSE,
    )
    talker.listener(HERE)
    f.equal("a client of the one for IPv4", talker.connect(talker.socket(), HERE), 0)
    f.isWhole(h)
    isInRust(f, h, "bind", "connect", "setsockopt")
  },
  "a client that an epoll watches finds the listener for its kind of address too"(f) {
    const h = new Hand(false)
    const talker = new Talker(f, h)
    const watching = new Watching(h)
    talker.must("listen", aloneAt(talker, SocketType.STREAM), 4)
    const listener = talker.listener(HERE)
    const client = talker.socket()
    // TypeScript makes the connections of such a one.
    watching.control(watching.create(), Ctl.ADD, client)
    f.equal("connect", talker.connect(client, HERE), 0)
    f.equal("accept", talker.accept(listener), 0)
    f.isWhole(h)
  },
  "a datagram finds the socket for its kind of address, also when TypeScript sends it"(f) {
    const h = new Hand(false)
    const talker = new Talker(f, h)
    const { kernel } = h.world
    aloneAt(talker, SocketType.DGRAM)
    const there = talker.socket(Domain.INET4, SocketType.DGRAM)
    talker.bind(there, HERE)
    const sender = talker.socket(Domain.INET4, SocketType.DGRAM)
    f.equal("connect", talker.connect(sender, HERE), 0)
    // As the call does with which the time of a program is over.
    const { slot } = h.task
    const sent = socketsOf(kernel).send(
      slot,
      kernel.file(slot, sender),
      Uint8Array.of(ONE),
      undefined,
    )
    f.equal("send", sent, 1)
    talker.receives(there, ONE, 1)
    f.isWhole(h)
  },
  "whoever talks by IPv4 has such an address for a socket of IPv6"(f) {
    const h = new Hand(false)
    const talker = new Talker(f, h)
    const mapped = inet6(PORT, MAPPED).join()
    const listener = talker.listener(inet6(PORT, []), 4)
    const client = talker.socket(Domain.INET6)
    f.equal("connect", talker.connect(client, inet6(PORT, MAPPED)), 0)
    f.equal("the server for the client", talker.name(client, "getpeername"), mapped)
    f.equal("accept", talker.accept(listener), 0)
    f.isTrue("who came", talker.address.includes(MAPPED.join()))
    f.equal("the server's own", talker.name(talker.told, "getsockname"), mapped)
    const there = talker.socket(Domain.INET6, SocketType.DGRAM)
    talker.bind(there, inet6(OTHER_PORT, []))
    for (const [from, to, address] of [
      [Domain.INET4, inet(OTHER_PORT), MAPPED],
      [Domain.INET6, inet6(OTHER_PORT, MAPPED), MAPPED],
      [Domain.INET6, inet6(OTHER_PORT), [1]],
    ] as const) {
      const sender = talker.socket(from, SocketType.DGRAM)
      talker.bind(sender, from === Domain.INET4 ? inet(PORT) : inet6(PORT, []))
      f.equal("send", talker.sendTo(sender, to, ONE), 0)
      talker.receives(there, ONE, 100)
      f.equal(`who sent to ${to.join()}`, talker.address, inet6(PORT, address).join())
      talker.program.close(sender)
    }
    f.isWhole(h)
    isInRust(f, h, "sendto", "recvfrom", "getpeername", "getsockname")
  },
  "an address of this computer is one in the form of IPv6 too, and never goes to the gateway"(f) {
    const [h, talker, gate] = two(f)
    const { kernel } = h.world
    const gateway = gate.socket(Domain.INET4, SocketType.STREAM | TypeFlag.NONBLOCK)
    const number = socketsOf(kernel).openGateway(kernel.file(h.task.slot, gateway))
    kernel.setProc(h.task.slot, P.Gateway, number)
    const listener = talker.listener(HERE, 8)
    const there = talker.socket(Domain.INET4, SocketType.DGRAM)
    talker.bind(there, HERE)
    const quick = (): number => talker.socket(Domain.INET6, SocketType.STREAM | TypeFlag.NONBLOCK)
    for (const host of [
      [0, 0, 0, 0],
      [127, 0, 0, 1],
      [127, 9, 9, 9],
    ]) {
      const to = (port: number): Uint8Array => inet6(port, [0xff, 0xff, ...host])
      f.equal(`connect to ${host.join(".")}`, talker.connect(quick(), to(PORT)), 0)
      f.equal(`accept from ${host.join(".")}`, talker.accept(listener), 0)
      const lost = quick()
      f.equal(
        `connect to nobody at ${host}`,
        talker.connect(lost, to(OTHER_PORT)),
        NetErrno.INPROGRESS,
      )
      f.equal("what became of that", talker.option(lost, SocketOption.ERROR), NetErrno.CONNREFUSED)
      const sender = talker.socket(Domain.INET6, SocketType.DGRAM)
      f.equal(`send to ${host.join(".")}`, talker.sendTo(sender, to(PORT), ONE), 0)
      talker.receives(there, ONE, 100)
    }
    f.equal("what came to the gateway", gate.accept(gateway), Errno.AGAIN)
    f.isWhole(h)
    isInRust(f, h, "connect", "accept4", "sendto")
  },
  "a datagram socket lets go of its peer when it connects to nobody"(f) {
    const h = new Hand(false)
    const talker = new Talker(f, h)
    const [here, other] = [PORT, OTHER_PORT].map((port) => {
      const fd = talker.socket(Domain.INET4, SocketType.DGRAM)
      talker.bind(fd, inet(port))
      return fd
    }) as [number, number]
    f.equal("connect", talker.connect(here, inet(PORT + 5)), 0)
    f.equal("while it has a peer", talker.sendTo(other, HERE, ONE), 0)
    f.equal("connect to nobody", talker.connect(here, Uint8Array.of(NO_DOMAIN)), 0)
    f.equal("its peer", talker.name(here, "getpeername"), NetErrno.NOTCONN)
    f.equal("its own port", talker.name(here, "getsockname"), HERE.join())
    f.equal("a send to the peer", talker.send(here, ONE), NetErrno.DESTADDRREQ)
    f.equal("a send from another", talker.sendTo(other, HERE, 0x54), 0)
    talker.receives(here, 0x54, 100)
    f.equal(
      "a stream",
      talker.connect(talker.socket(), Uint8Array.of(NO_DOMAIN)),
      NetErrno.AFNOSUPPORT,
    )
    f.isWhole(h)
    isInRust(f, h, "connect", "sendto", "recvfrom")
  },
  "a datagram by IPv6 may be 20 bytes longer"(f) {
    const h = new Hand(false)
    const talker = new Talker(f, h)
    const there = talker.socket(Domain.INET6, SocketType.DGRAM)
    talker.bind(there, inet6(PORT, []))
    const sender = talker.socket(Domain.INET6, SocketType.DGRAM)
    const [longest, longest6] = [65_507, 65_527]
    for (const [to, bytes] of [
      [inet6(PORT), longest6],
      [inet6(PORT, MAPPED), longest],
    ] as const) {
      f.equal(`${bytes} bytes`, talker.sendTo(sender, to, ONE, bytes), 0)
      talker.receives(there, ONE, bytes)
      f.equal("one more", talker.sendTo(sender, to, ONE, bytes + 1), NetErrno.MSGSIZE)
    }
    f.isWhole(h)
    isInRust(f, h, "sendto", "recvfrom")
  },
  // A pipe is another matter: there Linux signals beside a part.
  "a long write that ends with its part brings no signal, but the next one does"(f) {
    for (const [way, { domain, by, leave }] of Object.entries(CUTS)) {
      const [h, client, server] = two(f)
      const ends = connection(client, server, domain)
      const { program } = client
      const handled = handles(client, Signal.PIPE, RAN)
      onWakes(client, () => leave(server, ends))
      program.fill(ONE, 2 * PIPE_BYTES)
      program.list([BUFFER, 2 * PIPE_BYTES])
      f.equal(`${way}: the write`, program.write(ends[0]), 0)
      f.equal(`${way}: its part`, program.moved, PIPE_BYTES)
      f.equal(`${way}: signals`, handled(), 0)
      f.equal(`${way}: the next one`, program.write(ends[0]), Errno.PIPE)
      f.equal(`${way}: signals for that`, handled(), 1)
      f.isWhole(h)
      isInRust(f, h, by)
    }
  },
} satisfies Cases

/** How many checks of each case fail on the core in TypeScript. If there are fewer, some of them no longer see their fault. */
const FAULTS: Readonly<Record<string, number>> = {
  "a path keeps bytes that are no text": 8,
  "a connect needs the right to write to the file of the socket": 2,
  "a path is the wrong kind of address for a socket of the internet, whatever is there": 4,
  "a connection keeps the port that its side has": 5,
  "a server begins anew beside its old connections when it says so": 2,
  "a connection keeps the name that its side has, and one that was taken has none of its own": 1,
  "a queue takes one connection more than its listener asks for": 2,
  "a longer queue lets one in that waits": 1,
  "a call waits as long as its socket said when the wait began": 4,
  "a call after a part of a send hears of the reset, and the next one of the broken connection": 1,
  "a call for another kind of socket says why it can't be": 4,
  "nobody opens the file of a socket": 4,
  "each side of a local connection knows the name of the other": 3,
  "SO_LINGER is told as it was set": 4,
  "an option is cut to the room that there is": 6,
  "a socket has neither the addresses nor the options of another family": 10,
  "a listener for IPv6 alone leaves IPv4 and its port to others": 6,
  "a client that an epoll watches finds the listener for its kind of address too": 3,
  "a datagram finds the socket for its kind of address, also when TypeScript sends it": 4,
  "whoever talks by IPv4 has such an address for a socket of IPv6": 5,
  // 0 as soon as #2243 is here, which repairs this in TypeScript too: it takes `::ffff:0.0.0.0` for another computer.
  "an address of this computer is one in the form of IPv6 too, and never goes to the gateway": 8,
  "a datagram socket lets go of its peer when it connects to nobody": 6,
  "a datagram by IPv6 may be 20 bytes longer": 4,
  "a long write that ends with its part brings no signal, but the next one does": 12,
} satisfies Readonly<Record<keyof typeof cases, number>>
const findsFaults =
  (name: string, run: Case): Case =>
  async (f) => {
    const findings = new Findings()
    await run(findings)
    const { wrong } = findings
    f.equal(`how many checks fail, ${wrong.join("; ")}`, wrong.length, FAULTS[name])
  }

const chosen = coreNamed(process.env.LAB_CORE)
await chooseCore(chosen, coreFile)
const hasFaults = chosen === Core.TYPESCRIPT
await runCases(
  hasFaults
    ? Object.fromEntries(Object.entries(cases).map(([name, run]) => [name, findsFaults(name, run)]))
    : cases,
  () => false,
)
