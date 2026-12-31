/**
 * How sockets wait, and what ends that: another side, a time limit, a handler, or an answer from another computer.
 * In a process of its own: `LAB_CORE=rust bun packages/waffle/tests/kernel/core/talks.ts [CASE...]`.
 */
import { makeTask } from "../../../kernel/worker/task/task.ts"
import { setProcessWord } from "../processes.ts"
import { Hand } from "../../../../../lab/combined/core/cases.ts"
import { DNS_PORT } from "../../../browser/net/net-constants.ts"
import {
  LINGER_BYTES,
  Message,
  OptionLevel,
  SocketOption,
  TIMEVAL_BYTES,
  TypeFlag,
} from "../../../kernel/abi/socket-wire.ts"
import { Clock, ENOTSUP, ENXIO, FT_SOCKET, FT_SYMLINK, Open } from "../../../kernel/abi/wire.ts"
import { FileSystem } from "../../../kernel/abi/file-calls.ts"
import { Socket } from "../../../kernel/tables/rows.ts"
import { Domain, NetErrno, Shut, SocketType } from "../../../kernel/tables/sockets.ts"
import { Errno, F, P, Signal } from "../../../kernel/tables/layout.ts"
import { answering, AT_CWD, newWorker, OTHER, USERS } from "../world.ts"
import { Core, coreNamed } from "./builds.ts"
import { CheckedCore } from "./checked.ts"
import { coreFile } from "./files.ts"
import { type Case, isInRust as isFileCallInRust, runCases } from "./findings.ts"
import { reachesOthersBy, settle, socketWord } from "./gateways.ts"
import { FOLDER, mountOutside } from "./outside.ts"
import { fstat, modeOf, ownerOf, symlink } from "./programs.ts"
import { childOf, secondThread, thread } from "./relatives.ts"
import { type Asked, forErrors, inTime, toRead, toWrite } from "./polling.ts"
import { Asleep, BUFFER, OUT } from "./program.ts"
import {
  ADDRESS,
  FLAGS,
  inet,
  inet6,
  putAddress,
  RESULT,
  type SocketName,
  unix,
  VALUE,
} from "./socket-steps.ts"
import { chooseCore } from "./version.ts"
import { Talker, onWakes, handles, interrupt, isInRust, two, kept, keptToo } from "./talker.ts"

const LITTLE = 100
const STAGE_BYTES = 8192
const PIPE_BYTES = 65536
const LONGEST_DATAGRAM = 65507
const [PORT, OTHER_PORT] = [5000, 5001] as const
const FAR = inet(PORT, [10, 0, 0, 1])
const LIMIT_MS = 20
const LONG_MS = 100_000
/** The end of `::ffff:127.0.0.1`. */
const MAPPED = [0xff, 0xff, 127, 0, 0, 1] as const
/** What a program's dispatcher answers after a handler, and after one with `SA_RESTART`. */
const RAN = 1
const RAN_AND_RESTARTS = 1 | 2
/** A poll with this never waits. */
const NOW = inTime(Clock.MONOTONIC, 0)
const [ONE, TWO] = [0x4f, 0x54] as const

/** A child of the first process in another Worker. It has the descriptors that are open now. */
function anotherProcess({ f, h }: Talker): Talker {
  const child = childOf(h, h.task)
  const { kernel, at, tasks } = h.world
  return new Talker(f, new Hand(false).with(newWorker(kernel.memory, at, OTHER, tasks)), child)
}
/** Runs `act` when the module is about to take the lock for the time number `step`, from now on. */
function beforeStep({ world }: Hand, step: number, act: () => void): void {
  let left = step
  const count = (): void => {
    world.meanwhile = --left > 0 ? count : undefined
    if (left === 0) act()
  }
  world.meanwhile = count
}

/** A listener whose queue has no more room. */
function fullListener(talker: Talker, address = inet(PORT)): number {
  const listener = talker.listener(address)
  const quick = SocketType.STREAM | TypeFlag.NONBLOCK
  // The first call without room can have a pending TCP connection. Withdraw that probe.
  for (;;) {
    const fd = talker.socket(address[0], quick)
    if (talker.connect(fd, address) === 0) continue
    talker.f.equal("close the probe", talker.program.close(fd), 0)
    return listener
  }
}

const cases: Readonly<Record<string, Case>> = {
  "accept waits for a connection and tells whose it is"(f) {
    const [h, server, client] = two(f)
    const listener = server.listener(inet(PORT))
    let fd = 0
    const waits = onWakes(server, () => {
      f.isTrue("the thread keeps no file while it waits", kept(h) !== 0)
      fd = client.socket()
      f.equal("connect", client.connect(fd, inet(PORT)), 0)
    })
    f.equal("accept", server.accept(listener, TypeFlag.NONBLOCK), 0)
    const accepted = server.told
    f.equal("waits", waits(), 1)
    f.equal("a file that the thread still keeps", kept(h), 0)
    f.equal("the address of the other side", server.address, client.name(fd, "getsockname"))
    f.equal("the peer of the client", client.name(fd, "getpeername"), inet(PORT).join())
    f.equal("send", client.send(fd, ONE), 0)
    server.receives(accepted, ONE, LITTLE)
    f.equal("the accepted one doesn't wait", server.receive(accepted), Errno.AGAIN)
    f.isWhole(h)
    isInRust(f, h, "socket", "bind", "listen", "accept4", "connect", "getsockname", "getpeername")
  },
  "whoever accepts a local connection learns the process that made it"(f) {
    const h = new Hand(false)
    const server = new Talker(f, h)
    const listener = server.listener(unix("\0there"))
    const child = anotherProcess(server)
    const { kernel } = h.world
    const { pid, slot } = child.program.by!
    const IMAGE = 7
    setProcessWord(kernel, slot, P.Executed, IMAGE)
    // One of its threads connects. Which program it is stands in the row of the process.
    const other = thread(child.h, child.program.by!, true)
    const client = new Talker(f, child.h, makeTask(other, pid, slot, kernel.proc(other, P.Thread)))
    const fd = client.socket(Domain.UNIX)
    f.equal("connect", client.connect(fd, unix("\0there")), 0)
    f.equal("accept", server.accept(listener), 0)
    const accepted = server.told
    f.equal("the process", server.option(accepted, SocketOption.PEERCRED), pid)
    f.equal("its program", socketWord(kernel, h.task.slot, accepted, Socket.PeerImage), IMAGE)
    f.isWhole(h)
    isInRust(f, h, "accept4", "getsockopt")
    isInRust(f, child.h, "socket", "connect")
  },
  "the port of the kernel's name server is not for programs"(f) {
    const h = new Hand(false)
    const talker = new Talker(f, h)
    const bind = (domain: Domain, type: SocketType, address: Uint8Array): number | undefined =>
      talker.net(
        "bind",
        talker.socket(domain, type),
        ...putAddress(talker.program.place.memory!, address),
      )
    for (const type of [SocketType.STREAM, SocketType.DGRAM])
      for (const [what, domain, address] of [
        ["everywhere", Domain.INET4, inet(DNS_PORT, [0, 0, 0, 0])],
        ["here", Domain.INET4, inet(DNS_PORT)],
        ["here by IPv6", Domain.INET6, inet6(DNS_PORT)],
        ["here, an IPv4 address in the form of IPv6", Domain.INET6, inet6(DNS_PORT, MAPPED)],
      ] as const)
        f.equal(`${what}, ${type}`, bind(domain, type, address), Errno.ACCES)
    f.equal("the next port", bind(Domain.INET4, SocketType.STREAM, inet(DNS_PORT + 1)), 0)
    f.isWhole(h)
    isInRust(f, h, "bind")
  },
  "a pipe and a socket belong to whoever makes them, and a connection to whoever accepts it"(f) {
    const h = new Hand(false)
    const { kernel } = h.world
    const server = new Talker(f, h)
    const listener = server.listener(inet(PORT))
    const client = anotherProcess(server)
    const users = [
      [server, h.task, 1000, 100],
      [client, client.program.by!, 1001, 200],
    ] as const
    for (const [, { home }, uid, gid] of users) {
      setProcessWord(kernel, home, P.Uid, uid)
      setProcessWord(kernel, home, P.Gid, gid)
    }
    const accepts = (): number => {
      f.equal("connect", client.connect(client.socket(), inet(PORT)), 0)
      f.equal("accept", server.accept(listener), 0)
      return server.told
    }
    const accepted = accepts()
    for (const [talker, { slot }, uid, gid] of users) {
      const { program } = talker
      f.equal("pipe", program.pipe(), 0)
      const ends = [OUT, OUT + 4].map((at) => program.view.getUint32(at, true))
      const fds = ends.concat(talker.pair(), talker.socket(), talker === server ? accepted : [])
      const makers = fds.map((fd) => {
        const file = kernel.file(slot, fd)
        return `${kernel.fileWord(file, F.Uid)}:${kernel.fileWord(file, F.Gid)}`
      })
      const wanted = fds.map(() => `${uid}:${gid}`).join()
      f.equal(`the makers for ${uid}`, makers.join(), wanted)
      f.equal(`what fstat says to ${uid}`, fds.map((fd) => program.ownerOf(fd)).join(), wanted)
    }
    f.isWhole(h)
    isInRust(f, h, "socket", "socketpair", "accept4")
  },
  "accept gives up after its time limit"(f) {
    const h = new Hand(false)
    const server = new Talker(f, h)
    const listener = server.listener(unix("\0here"))
    server.limit(listener, SocketOption.RCVTIMEO, LIMIT_MS)
    let waits = 0
    server.program.onPark = () => void waits++
    const begin = performance.now()
    f.equal("accept", server.accept(listener), Errno.AGAIN)
    f.isTrue("it was over too soon", performance.now() - begin > LIMIT_MS - 1)
    f.isTrue("it did not wait", waits > 0)
    f.isWhole(h)
    isInRust(f, h, "accept4", "setsockopt")
  },
  "O_PATH names a socket and a final link without opening either"(f) {
    const h = new Hand(false)
    const talker = new Talker(f, h)
    const { program } = talker
    const socket = "/open/socket"
    const link = "/open/alias"
    talker.listener(unix(socket))
    symlink(h, socket, link)
    // TypeScript opens the socket as a regular file. Linux refuses it.
    f.equal("ordinary open", program.open(socket), isInTypeScript ? 0 : ENXIO)
    if (isInTypeScript) program.close(program.opened!)
    for (const [path, type] of [
      [socket, FT_SOCKET],
      [link, FT_SYMLINK],
    ] as const) {
      f.equal(path, program.open(path, 0, 0, Open.PATH, 0), 0)
      const fd = program.opened!
      f.equal("stat", program.fstat(fd), 0)
      f.equal("type", program.facts.type, type)
      f.equal("close", program.close(fd), 0)
    }
    isFileCallInRust(f, h, "path_open_mode")
    f.isWhole(h)
  },
  "the name of a socket can be a file"(f) {
    const h = new Hand(false)
    const talker = new Talker(f, h)
    const { kernel, root } = h.world
    root.mount("/open/d")
    setProcessWord(kernel, h.task.slot, P.Umask, 0o027)
    for (const path of ["/open/name", "/open/d/name"]) {
      const listener = talker.listener(unix(`${path}\0and more`))
      const file = h.look(path)
      f.equal(`type of ${path}`, file.type, FT_SOCKET)
      f.equal(`mode of ${path}`, file.mode & 0o777, 0o750)
      // The number of a file in memory is below 0 there, because one on disk may have it too.
      const number = file.dev === FileSystem.FILES ? file.ino : -file.ino
      f.equal(`number of ${path}`, socketWord(kernel, h.task.slot, listener, Socket.Inode), number)
      f.equal(`connect to ${path}`, talker.connect(talker.socket(Domain.UNIX), unix(path)), 0)
      f.equal(`accept from ${path}`, talker.accept(listener), 0)
    }
    f.isWhole(h)
    isInRust(f, h, "bind", "connect")
  },
  "a path that can't be the name of a socket, or isn't one"(f) {
    const h = new Hand(false)
    h.addProc()
    const talker = new Talker(f, h)
    const { root } = h.world
    root.put("/open/file", new Uint8Array(1), 0o666)
    // The number of its device is where a socket's file has the number of the socket.
    root.device("/open/device", 1 << 20)
    const listener = talker.listener(unix("/open/name"))
    const fresh = talker.socket(Domain.UNIX)
    const bind = (path: string): number | undefined =>
      talker.net("bind", fresh, ...putAddress(talker.program.place.memory!, unix(path)))
    for (const [path, named, reached] of [
      ["/open/file", NetErrno.ADDRINUSE, NetErrno.CONNREFUSED],
      ["/open/device", NetErrno.ADDRINUSE, NetErrno.CONNREFUSED],
      ["/open", NetErrno.ADDRINUSE, NetErrno.CONNREFUSED],
      ["/none/name", Errno.NOENT, Errno.NOENT],
      ["/open/name/below", Errno.NOTDIR, Errno.NOTDIR],
      // A link to nothing: a socket doesn't make its file through one.
      ["/open/new", NetErrno.ADDRINUSE, Errno.NOENT],
      ["/proc/self/status", NetErrno.ADDRINUSE, NetErrno.CONNREFUSED],
    ] as const) {
      f.equal(`bind to ${path}`, bind(path), named)
      f.equal(`connect to ${path}`, talker.connect(talker.socket(Domain.UNIX), unix(path)), reached)
    }
    f.equal("bind to a name that is taken", bind("/open/name"), NetErrno.ADDRINUSE)
    f.equal("bind", bind("/open/fresh"), 0)
    f.equal("bind once more", bind("/open/another"), Errno.INVAL)
    f.equal("the file that it would have", h.stat("/open/another"), -Errno.NOENT)

    talker.program.close(listener)
    f.equal("another one in its row", talker.listener(unix("\0another")), listener)
    const client = talker.socket(Domain.UNIX)
    f.equal(
      "connect to who has gone",
      talker.connect(client, unix("/open/name")),
      NetErrno.CONNREFUSED,
    )
    f.isWhole(h)
    isInRust(f, h, "bind", "connect")
  },
  "a folder of the computer has no sockets of programs, and nobody but the kernel has to know that"(
    f,
  ) {
    const h = new Hand(false)
    mountOutside(h.world)
    const talker = new Talker(f, h)
    const name = putAddress(talker.program.place.memory!, unix(`${FOLDER}/name`))
    for (const call of ["bind", "connect"] as const)
      f.equal(call, talker.net(call, talker.socket(Domain.UNIX), ...name), ENOTSUP)
    f.isWhole(h)
    isInRust(f, h, "bind", "connect")
  },
  "a device with the number that a listener of the internet has come to is no socket"(f) {
    const h = new Hand(false)
    const talker = new Talker(f, h)
    // The number of the device is where a socket's file has the number of the socket, and this is the first one.
    h.world.root.device("/open/device", 1)
    const number = h.look("/open/device").ino
    // A server that begins anew so often has the same row each time.
    for (let begun = 1; begun < number; begun++) talker.program.close(talker.listener(inet(PORT)))
    f.equal("the row of the last one", talker.listener(inet(PORT)), 0)
    f.equal(
      `connect to file ${number}`,
      talker.connect(talker.socket(Domain.UNIX), unix("/open/device")),
      NetErrno.CONNREFUSED,
    )
    f.isWhole(h)
    isInRust(f, h, "connect")
  },
  "an accepted socket has the options and the time limits of its listener"(f) {
    const h = new Hand(false)
    const talker = new Talker(f, h)
    const { RCVTIMEO, SNDTIMEO, KEEPALIVE } = SocketOption
    const listener = talker.listener(inet(PORT))
    const client = talker.socket()
    talker.limit(listener, RCVTIMEO, 7000)
    talker.limit(listener, SNDTIMEO, 9000)
    talker.program.view.setInt32(VALUE, 1, true)
    talker.must("setsockopt", listener, OptionLevel.SOCKET, KEEPALIVE, VALUE, 4)
    f.equal("connect", talker.connect(client, inet(PORT)), 0)
    f.equal("accept", talker.accept(listener), 0)
    const accepted = talker.told
    const wanted = [RCVTIMEO, SNDTIMEO, KEEPALIVE]
    const told = (fd: number): string => wanted.map((option) => talker.option(fd, option)).join()
    f.equal("the accepted one", told(accepted), "7,9,1")
    f.equal("the client", told(client), "0,0,0")
    f.isWhole(h)
    isInRust(f, h, "getsockopt", "setsockopt", "connect")
  },
  "a time limit that is no time changes nothing"(f) {
    const h = new Hand(false)
    const talker = new Talker(f, h)
    const { program } = talker
    const [one] = talker.pair()
    talker.limit(one, SocketOption.RCVTIMEO, 7000)
    const sets = (seconds: bigint, micros: bigint, bytes = TIMEVAL_BYTES): number | undefined => {
      program.view.setBigInt64(VALUE, seconds, true)
      program.view.setBigInt64(VALUE + 8, micros, true)
      const option = [OptionLevel.SOCKET, SocketOption.RCVTIMEO] as const
      return talker.net("setsockopt", one, ...option, VALUE, bytes)
    }
    f.equal("a million microseconds", sets(0n, 1_000_000n), Errno.INVAL)
    f.equal("less than none", sets(0n, -1n), Errno.INVAL)
    f.equal("a second less than none", sets(-1n, 0n), Errno.INVAL)
    f.equal("half of a time", sets(1n, 0n, TIMEVAL_BYTES / 2), Errno.INVAL)
    f.equal("the limit", talker.option(one, SocketOption.RCVTIMEO), 7)
    f.equal("the most microseconds", sets(1n, 999_999n), 0)
    f.equal("the new limit", talker.option(one, SocketOption.RCVTIMEO), 2)
    f.isWhole(h)
  },
  "connect waits for room at a listener that is full"(f) {
    const [h, client, server] = two(f)
    const listener = fullListener(server)
    const waits = onWakes(client, () => f.equal("accept", server.accept(listener), 0))
    const fd = client.socket()
    f.equal("connect", client.connect(fd, inet(PORT)), 0)
    f.equal("waits", waits(), 1)
    f.equal("connect once more", client.connect(fd, inet(PORT)), NetErrno.ISCONN)
    f.isWhole(h)
    isInRust(f, h, "connect", "accept4")
  },
  "the end of a full listener refuses who waits for room"(f) {
    const [h, client, server] = two(f)
    const listener = fullListener(server)
    onWakes(client, () => f.equal("close", server.program.close(listener), 0))
    f.equal("connect", client.connect(client.socket(), inet(PORT)), NetErrno.CONNREFUSED)
    f.isWhole(h)
  },
  // Its path leads into /proc by then, and such a connect is for TypeScript.
  "a connect that goes on in TypeScript has the socket that it began with"(f) {
    const [h, client, server] = two(f)
    h.addProc()
    const { by } = h.world
    const [way, file] = ["/open/way", "/proc/uptime"]
    const second = secondThread(h)
    const leadsTo = (target: string): number => by.symlink(second, target, AT_CWD, way)
    const listener = fullListener(server, unix("/open/name"))
    f.equal("symlink", leadsTo("/open/name"), 0)
    const [fd, plain] = [client.socket(Domain.UNIX), h.open("/open/a")]
    const waits = onWakes(client, () => {
      f.equal("unlink", by.unlink(second, AT_CWD, way), 0)
      f.equal("symlink to another place", leadsTo(file), 0)
      f.equal("dup by the other thread", by.dup(second, plain, fd, true, false), fd)
      f.equal("accept", server.accept(listener), 0)
    })
    const answer = client.connect(fd, unix(way))
    f.equal("waits", waits(), 1)
    f.equal("connect", answer, client.connect(client.socket(Domain.UNIX), unix(file)))
    f.isTrue(`it is a socket: ${answer}`, answer !== NetErrno.NOTSOCK)
    f.equal("a kept file", kept(h), 0)
    f.isWhole(h)
  },
  "nobody listens there"(f) {
    const h = new Hand(false)
    const client = new Talker(f, h)
    f.equal("connect", client.connect(client.socket(), inet(PORT)), NetErrno.CONNREFUSED)
    f.equal(
      "to a name",
      client.connect(client.socket(Domain.UNIX), unix("\0none")),
      NetErrno.CONNREFUSED,
    )
    const quick = client.socket(Domain.INET4, SocketType.STREAM | TypeFlag.NONBLOCK)
    f.equal("without waiting", client.connect(quick, inet(PORT)), NetErrno.INPROGRESS)
    f.equal("the error of it", client.option(quick, SocketOption.ERROR), NetErrno.CONNREFUSED)
    f.equal("and once more", client.option(quick, SocketOption.ERROR), 0)
    f.equal("the next connect", client.connect(quick, inet(PORT)), NetErrno.CONNABORTED)
    f.equal("and the one after it", client.connect(quick, inet(PORT)), NetErrno.INPROGRESS)
    f.equal("which hears why", client.connect(quick, inet(PORT)), NetErrno.CONNREFUSED)
    const ended = client.socket(Domain.INET4, SocketType.STREAM | TypeFlag.NONBLOCK)
    f.equal("another one", client.connect(ended, inet(PORT)), NetErrno.INPROGRESS)
    f.equal("shutdown", client.net("shutdown", ended, Shut.WRITE), NetErrno.NOTCONN)
    f.equal("a connect after that", client.connect(ended, inet(PORT)), Errno.INVAL)
    f.equal("another computer", client.connect(client.socket(), FAR), NetErrno.NETUNREACH)
    f.isWhole(h)
    isInRust(f, h, "connect", "getsockopt")
  },
  // A thread is asked, and the way out is in the row of its process.
  "another computer answers"(f) {
    const [h, gate, client] = two(f)
    const { kernel } = h.world
    const { slot } = h.task
    const listener = gate.socket()
    reachesOthersBy(kernel, slot, listener)
    const [there, refused] = [client.socket(), client.socket()]
    const quick = client.socket(Domain.INET4, SocketType.STREAM | TypeFlag.NONBLOCK)
    const accepted = (errno: number) => (): void => {
      f.equal("accept of the gateway", gate.accept(listener), 0)
      f.equal("settle", settle(kernel, slot, gate.told, errno), 0)
    }
    onWakes(client, accepted(0))
    f.equal("connect", client.connect(there, FAR), 0)
    f.equal("its peer", client.name(there, "getpeername"), FAR.join())
    onWakes(client, accepted(NetErrno.CONNREFUSED))
    f.equal("connect that is refused", client.connect(refused, FAR), NetErrno.CONNREFUSED)
    client.program.onPark = () => {
      throw new Asleep("it may not wait")
    }
    f.equal("connect that doesn't wait", client.connect(quick, FAR), NetErrno.INPROGRESS)
    f.equal("another one", client.connect(quick, FAR), NetErrno.ALREADY)
    f.equal("send before that", client.send(quick, ONE), Errno.AGAIN)
    f.equal("a long one before that", client.send(quick, ONE, PIPE_BYTES), Errno.AGAIN)
    accepted(0)()
    f.equal("connect that finds it made", client.connect(quick, FAR), 0)
    f.equal("and the next", client.connect(quick, FAR), NetErrno.ISCONN)
    f.isWhole(h)
    isInRust(f, h, "connect", "accept4", "getpeername")
  },
  "an address of this computer is one in the form of IPv6 too, and never goes to the gateway"(f) {
    const [h, talker, gate] = two(f)
    const { kernel } = h.world
    const gateway = gate.socket(Domain.INET4, SocketType.STREAM | TypeFlag.NONBLOCK)
    reachesOthersBy(kernel, h.task.slot, gateway)
    const listener = talker.listener(inet(PORT), 8)
    const there = talker.socket(Domain.INET4, SocketType.DGRAM)
    talker.bind(there, inet(PORT))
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
  "a connect with a time limit gives up, and the connection still comes"(f) {
    const [h, client, gate] = two(f)
    const { kernel } = h.world
    const listener = gate.socket()
    reachesOthersBy(kernel, h.task.slot, listener)
    const fd = client.socket()
    client.limit(fd, SocketOption.SNDTIMEO, LIMIT_MS)
    let waits = 0
    client.program.onPark = () => void waits++
    f.equal("connect", client.connect(fd, FAR), NetErrno.INPROGRESS)
    f.isTrue("it did not wait", waits > 0)
    f.equal("accept of the gateway", gate.accept(listener), 0)
    f.equal("settle", settle(kernel, h.task.slot, gate.told, 0), 0)
    f.equal("the next connect", client.connect(fd, FAR), 0)
    f.isWhole(h)
    isInRust(f, h, "connect")
  },
  "a receive with a time limit gives up, and any handler ends it"(f) {
    const h = new Hand(false)
    const talker = new Talker(f, h)
    const [one] = talker.pair()
    talker.limit(one, SocketOption.RCVTIMEO, LIMIT_MS)
    let waits = 0
    talker.program.onPark = () => void waits++
    const begin = performance.now()
    f.equal("receive", talker.receive(one), Errno.AGAIN)
    f.isTrue("it was over too soon", performance.now() - begin > LIMIT_MS - 1)
    f.isTrue("it did not wait", waits > 0)
    talker.limit(one, SocketOption.RCVTIMEO, LONG_MS)
    const handled = handles(talker, Signal.INT, RAN_AND_RESTARTS)
    const until: number[] = []
    onWakes(talker, () => {
      until.push(h.task.deadline - performance.now())
      interrupt(h)
    })
    f.equal("receive with a handler", talker.receive(one), Errno.INTR)
    f.equal("handlers that ran", handled(), 1)
    const [left = 0] = until
    f.isTrue(`it sleeps for ${left} ms`, left > LONG_MS / 2 && left <= LONG_MS)
    f.isWhole(h)
    isInRust(f, h, "recvfrom", "setsockopt")
  },
  "a handler with SA_RESTART lets a receive go on, and one without it ends it"(f) {
    const [h, reader, writer] = two(f)
    const [one, other] = reader.pair()
    let handled = handles(reader, Signal.INT, RAN_AND_RESTARTS)
    onWakes(
      reader,
      () => interrupt(h),
      () => f.equal("send", writer.send(other, ONE), 0),
    )
    reader.receives(one, ONE, LITTLE)
    f.equal("handlers that ran", handled(), 1)
    handled = handles(reader, Signal.INT, RAN)
    onWakes(reader, () => interrupt(h))
    f.equal("receive", reader.receive(one), Errno.INTR)
    f.equal("handlers that ran then", handled(), 1)
    f.equal("a file that the thread still keeps", kept(h), 0)
    f.isWhole(h)
    isInRust(f, h, "recvfrom", "send")
  },
  "a receive that wants everything waits for each part"(f) {
    const [h, reader, writer] = two(f)
    const [one, other] = reader.pair()
    const sends = (): void => f.equal("send", writer.send(other, ONE, STAGE_BYTES), 0)
    const waits = onWakes(reader, sends, sends, sends)
    reader.receives(one, ONE, 2.5 * STAGE_BYTES, Message.WAITALL)
    f.equal("waits", waits(), 3)
    f.equal("a file that the thread still keeps", kept(h), 0)
    onWakes(reader, () => f.equal("shutdown", writer.net("shutdown", other, Shut.WRITE), 0))
    reader.receives(one, ONE, STAGE_BYTES / 2, Message.WAITALL, STAGE_BYTES)
    reader.receives(one, ONE, 0, Message.WAITALL, STAGE_BYTES)
    f.isWhole(h)
    isInRust(f, h, "recvfrom", "shutdown")
  },
  "a look at more than the stage holds leaves everything there"(f) {
    const [h, reader, writer] = two(f)
    const [one, other] = reader.pair()
    f.equal("send", writer.send(other, ONE, 2 * STAGE_BYTES), 0)
    f.equal("send of others", writer.send(other, TWO, STAGE_BYTES), 0)
    reader.receives(one, ONE, LITTLE, Message.PEEK)
    f.equal("look", reader.receive(one, PIPE_BYTES, Message.PEEK), 0)
    f.equal("how many", reader.told, 3 * STAGE_BYTES)
    f.equal("the first", reader.count(ONE), 2 * STAGE_BYTES)
    f.equal("the last", reader.count(TWO), STAGE_BYTES)
    reader.receives(one, ONE, 2 * STAGE_BYTES)
    reader.receives(one, TWO, STAGE_BYTES)
    f.equal("a file that the thread still keeps", kept(h), 0)
    f.isWhole(h)
    isInRust(f, h, "recvfrom")
  },
  "another process reads between two steps of a look"(f) {
    const h = new Hand(false)
    const reader = new Talker(f, h)
    const [one, other] = reader.pair()
    const thief = anotherProcess(reader)
    f.equal("send", reader.send(other, ONE, STAGE_BYTES), 0)
    f.equal("send of others", reader.send(other, TWO, 2 * STAGE_BYTES), 0)
    beforeStep(h, 2, () => thief.receives(one, ONE, LITTLE))
    f.equal("look", reader.receive(one, PIPE_BYTES, Message.PEEK), 0)
    f.equal("how many", reader.told, STAGE_BYTES)
    f.equal("how many are the first", reader.count(ONE), STAGE_BYTES)
    f.equal("the next look", reader.receive(one, PIPE_BYTES, Message.PEEK), 0)
    f.equal("the next look, how many", reader.told, 3 * STAGE_BYTES - LITTLE)
    f.equal("a file that the process still keeps", kept(h), 0)
    f.isWhole(h)
  },
  "another process takes a datagram between two steps"(f) {
    const h = new Hand(false)
    const reader = new Talker(f, h)
    const [one, other] = [1, 2].map(() => reader.socket(Domain.INET4, SocketType.DGRAM)) as [
      number,
      number,
    ]
    reader.bind(one, inet(PORT))
    const thief = anotherProcess(reader)
    for (const how of [0, Message.PEEK]) {
      f.equal("send", reader.sendTo(other, inet(PORT), ONE, 3 * STAGE_BYTES), 0)
      f.equal("send of another", reader.sendTo(other, inet(PORT), TWO, 2 * STAGE_BYTES), 0)
      beforeStep(h, 2, () => thief.receives(one, ONE, 3 * STAGE_BYTES))
      reader.receives(one, TWO, 2 * STAGE_BYTES, how, PIPE_BYTES)
      f.equal("a file that the process still keeps", kept(h), 0)
    }
    reader.receives(one, TWO, 2 * STAGE_BYTES)
    f.isWhole(h)
  },
  "nobody can read what a send writes"(f) {
    const h = new Hand(false)
    const talker = new Talker(f, h)
    const [one, other] = talker.pair()
    f.equal("close", talker.program.close(other), 0)
    const handled = handles(talker, Signal.PIPE, RAN)
    f.equal("send", talker.send(one, ONE), Errno.PIPE)
    f.equal("signals", handled(), 1)
    f.equal(
      "send that wants no signal",
      talker.send(one, ONE, LITTLE, Message.NOSIGNAL),
      Errno.PIPE,
    )
    f.equal("signals for that", handled(), 1)
    f.isWhole(h)
    isInRust(f, h, "send")
  },
  "the first bytes to a connection that the other side has closed get lost, and are an error"(f) {
    const [h, client, server] = two(f)
    const listener = server.listener(inet(PORT))
    const fd = client.socket()
    f.equal("connect", client.connect(fd, inet(PORT)), 0)
    f.equal("accept", server.accept(listener), 0)
    f.equal("close", server.program.close(server.told), 0)
    client.receives(fd, ONE, 0)
    f.equal("the error before", client.option(fd, SocketOption.ERROR), 0)
    f.equal("send", client.send(fd, ONE), 0)
    f.equal("how much went", client.told, LITTLE)
    f.equal("the error", client.option(fd, SocketOption.ERROR), Errno.PIPE)
    f.equal("and once more", client.option(fd, SocketOption.ERROR), 0)
    f.equal("the next one", client.send(fd, ONE, 1, Message.NOSIGNAL), Errno.PIPE)
    f.isWhole(h)
  },
  "a long send to a connection that the other side has closed gets lost as a whole"(f) {
    const [h, client, server] = two(f)
    const listener = server.listener(inet(PORT))
    const fd = client.socket()
    f.equal("connect", client.connect(fd, inet(PORT)), 0)
    f.equal("accept", server.accept(listener), 0)
    f.equal("close", server.program.close(server.told), 0)
    f.equal("send", client.send(fd, ONE, 100_000, Message.NOSIGNAL), 0)
    f.equal("how much went", client.told, 100_000)
    f.equal("the next one", client.send(fd, ONE, 1, Message.NOSIGNAL), Errno.PIPE)
    f.isWhole(h)
  },
  "a local connection that was reset is broken for a new send, which leaves the error"(f) {
    const h = new Hand(false)
    const talker = new Talker(f, h)
    const [one, other] = talker.pair()
    f.equal("send", talker.send(one, ONE), 0)
    f.equal("close", talker.program.close(other), 0)
    f.equal("a new send", talker.send(one, ONE, 1, Message.NOSIGNAL), Errno.PIPE)
    f.equal("the error", talker.option(one, SocketOption.ERROR), NetErrno.CONNRESET)
    f.isWhole(h)
  },
  "a send of more than there is room for ends with its part"(f) {
    const [h, writer, reader] = two(f)
    const [one, other] = writer.pair()
    f.equal("send", writer.send(one, ONE, 2 * PIPE_BYTES, Message.DONTWAIT), 0)
    f.equal("how many", writer.told, PIPE_BYTES)
    f.equal("send of more", writer.send(one, ONE, LITTLE, Message.DONTWAIT), Errno.AGAIN)
    writer.limit(one, SocketOption.SNDTIMEO, LIMIT_MS)
    writer.program.onPark = () => {}
    f.equal("send until the limit", writer.send(one, ONE), Errno.AGAIN)
    writer.limit(one, SocketOption.SNDTIMEO, 0)
    onWakes(writer, () => reader.receives(other, ONE, PIPE_BYTES))
    f.equal("send that waits for room", writer.send(one, TWO), 0)
    reader.receives(other, TWO, LITTLE)
    f.isWhole(h)
    isInRust(f, h, "send", "setsockopt")
  },
  "datagrams keep their length and say who sent them"(f) {
    const [h, reader, writer] = two(f)
    const [one, other] = [reader, writer].map((it) =>
      it.socket(Domain.INET4, SocketType.DGRAM),
    ) as [number, number]
    reader.bind(one, inet(PORT))
    for (const bytes of [LITTLE, 0, STAGE_BYTES, STAGE_BYTES + 1, LONGEST_DATAGRAM]) {
      onWakes(reader, () => {
        f.equal(`send of ${bytes}`, writer.sendTo(other, inet(PORT), ONE, bytes), 0)
        f.equal(`send of ${bytes}, how many`, writer.told, bytes)
      })
      reader.receives(one, ONE, bytes, 0, PIPE_BYTES)
      f.equal("the sender", reader.address, inet(32768).join())
      f.equal("the flags", reader.program.view.getUint32(FLAGS, true), 0)
      f.equal("files that the threads still keep", kept(h) + keptToo(h), 0)
    }
    const tooLong = writer.sendTo(other, inet(PORT), ONE, LONGEST_DATAGRAM + 1)
    f.equal("send of more than one can have", tooLong, NetErrno.MSGSIZE)
    f.equal("send", writer.sendTo(other, inet(PORT), ONE, 3 * STAGE_BYTES), 0)
    reader.receives(one, ONE, 2 * STAGE_BYTES, Message.PEEK)
    f.equal("receive of a part", reader.receive(one, LITTLE, Message.TRUNC), 0)
    f.equal("its whole length", reader.told, 3 * STAGE_BYTES)
    f.equal("its flags", reader.program.view.getUint32(FLAGS, true), Message.TRUNC)
    f.equal("the rest is gone", reader.receive(one, LITTLE, Message.DONTWAIT), Errno.AGAIN)
    f.isWhole(h)
    isInRust(f, h, "sendto", "recvfrom", "socket")
  },
  "read and write move datagrams too"(f) {
    const h = new Hand(false)
    // The thread has to keep the socket from the type check through the transfer.
    secondThread(h)
    const talker = new Talker(f, h)
    const { program } = talker
    const fd = talker.socket(Domain.INET6, SocketType.DGRAM)
    talker.bind(fd, inet6(PORT))
    program.list([BUFFER, LITTLE])
    f.equal("write to nobody", program.write(fd), NetErrno.DESTADDRREQ)
    f.equal("no file kept after the error", kept(h) + keptToo(h), 0)
    f.equal("connect", talker.connect(fd, inet6(PORT)), 0)
    for (const bytes of [LITTLE, 3 * STAGE_BYTES]) {
      program.bytes.fill(ONE, BUFFER, BUFFER + bytes)
      // In TypeScript each piece of a long write becomes a datagram.
      const first = h.world.kernel.core === undefined ? bytes : bytes >> 1
      program.list([BUFFER, first], [BUFFER, bytes - first])
      f.equal(`write of ${bytes}`, program.write(fd), 0)
      f.equal(`write of ${bytes}, how many`, program.moved, bytes)
      f.equal("no file kept after the write", kept(h) + keptToo(h), 0)
      program.fill(0)
      program.list([BUFFER + bytes, bytes], [BUFFER, LITTLE])
      f.equal(`read of ${bytes}`, program.read(fd), 0)
      f.equal(`read of ${bytes}, how many`, program.moved, bytes)
      f.equal("no file kept after the read", kept(h) + keptToo(h), 0)
      const there = program.bytes.subarray(BUFFER + bytes, BUFFER + 2 * bytes)
      f.equal("how many are right", there.filter((it) => it === ONE).length, bytes)
    }
    f.isWhole(h)
  },
  "a datagram without room is dropped whole"(f) {
    const h = new Hand(false)
    const talker = new Talker(f, h)
    const [to, from] = [1, 2].map(() => talker.socket(Domain.INET4, SocketType.DGRAM)) as [
      number,
      number,
    ]
    talker.bind(to, inet(PORT))
    const MUCH = 5 * STAGE_BYTES
    f.equal("send", talker.sendTo(from, inet(PORT), ONE, MUCH), 0)
    f.equal("send without room", talker.sendTo(from, inet(PORT), TWO, MUCH), 0)
    f.equal("send of a little", talker.sendTo(from, inet(PORT), TWO), 0)
    talker.receives(to, ONE, MUCH)
    talker.receives(to, TWO, LITTLE)
    f.equal("one more", talker.receive(to, LITTLE, Message.DONTWAIT), Errno.AGAIN)
    f.isWhole(h)
  },
  "a datagram for a port that nobody has comes back as an error"(f) {
    const h = new Hand(false)
    const talker = new Talker(f, h)
    const fd = talker.socket(Domain.INET4, SocketType.DGRAM)
    f.equal("to somebody else", talker.sendTo(fd, inet(PORT), ONE), 0)
    f.equal("connect", talker.connect(fd, inet(OTHER_PORT)), 0)
    f.equal("send", talker.send(fd, ONE), 0)
    f.equal("receive", talker.receive(fd), NetErrno.CONNREFUSED)
    f.equal("send again", talker.send(fd, ONE), 0)
    f.equal("and once more", talker.send(fd, ONE), NetErrno.CONNREFUSED)
    f.equal("another computer", talker.sendTo(fd, FAR, ONE), NetErrno.NETUNREACH)
    f.isWhole(h)
    isInRust(f, h, "send", "sendto", "recvfrom", "connect")
  },
  "the end of one side"(f) {
    const [h, reader, writer] = two(f)
    const listener = reader.listener(inet(PORT))
    const fd = writer.socket()
    f.equal("shutdown of none", writer.net("shutdown", fd, Shut.WRITE), NetErrno.NOTCONN)
    f.equal("connect", writer.connect(fd, inet(PORT)), 0)
    f.equal("accept", reader.accept(listener), 0)
    const accepted = reader.told
    onWakes(reader, () => f.equal("shutdown", writer.net("shutdown", fd, Shut.WRITE), 0))
    reader.receives(accepted, ONE, 0)
    f.equal("send back", reader.send(accepted, TWO), 0)
    writer.receives(fd, TWO, LITTLE)
    f.equal("a wrong side", writer.net("shutdown", fd, 7), Errno.INVAL)
    writer.must("shutdown", fd, Shut.READ)
    f.equal("send to one that doesn't read any more", reader.send(accepted, TWO), 0)
    // Whoever closes with `linger` of no time drops everything.
    writer.program.view.setInt32(VALUE, 1, true)
    writer.program.view.setInt32(VALUE + 4, 0, true)
    const [level, option] = [OptionLevel.SOCKET, SocketOption.LINGER]
    writer.must("setsockopt", fd, level, option, VALUE, LINGER_BYTES)
    f.equal("close", writer.program.close(fd), 0)
    f.equal("close of the listener", reader.program.close(listener), 0)
    f.isWhole(h)
    isInRust(f, h, "shutdown", "accept4", "setsockopt")
  },
  "the end of a datagram socket says that nobody has sent anything"(f) {
    const [h, reader, writer] = two(f)
    const fd = reader.socket(Domain.INET4, SocketType.DGRAM)
    reader.bind(fd, inet(PORT))
    f.equal("connect", reader.connect(fd, inet(PORT)), 0)
    f.equal("send", writer.send(fd, ONE), 0)
    reader.receives(fd, ONE, LITTLE)
    onWakes(reader, () => writer.must("shutdown", fd, Shut.READ))
    reader.receives(fd, ONE, 0, 0, LITTLE)
    f.equal("the address", reader.address, "")
    f.isWhole(h)
    isInRust(f, h, "recvfrom", "shutdown")
  },
  "the end of a listener ends those who wait to be accepted"(f) {
    const [h, client, server] = two(f)
    const listener = server.listener(inet(PORT))
    const fd = client.socket()
    f.equal("connect", client.connect(fd, inet(PORT)), 0)
    onWakes(client, () => f.equal("close", server.program.close(listener), 0))
    f.equal("receive", client.receive(fd), NetErrno.CONNRESET)
    f.equal("the next one", client.receive(fd), 0)
    f.isWhole(h)
  },
  "what poll says about each kind of socket"(f) {
    const h = new Hand(false)
    const talker = new Talker(f, h)
    const { program } = talker
    const asks = (what: string, fd: number, want: string): void => {
      f.equal(what, program.poll(toRead(fd), toWrite(fd), forErrors(fd), NOW), 0)
      f.equal(`${what}, the answers`, program.heard, want)
    }
    const fresh = talker.socket()
    asks("a new one", fresh, "1 hup, 2 out+hup, 3 hup")
    const listener = talker.listener(inet(PORT))
    asks("a listener", listener, "4 time")
    f.equal("connect", talker.connect(fresh, inet(PORT)), 0)
    asks("a listener with somebody", listener, "1 in")
    asks("a connection", fresh, "2 out")
    f.equal("accept", talker.accept(listener), 0)
    const accepted = talker.told
    f.equal("send", talker.send(accepted, ONE), 0)
    asks("one with bytes", fresh, "1 in, 2 out")
    f.equal("send until it is full", talker.send(fresh, ONE, 2 * PIPE_BYTES, Message.DONTWAIT), 0)
    asks("a full one", fresh, "1 in")
    f.equal("shutdown", talker.net("shutdown", accepted, Shut.WRITE), 0)
    asks("one whose other side says nothing more", fresh, "1 in")
    f.equal("close", program.close(accepted), 0)
    asks("one whose other side is gone", fresh, "1 in+err+hup, 2 out+err+hup, 3 err+hup")
    const [one, other] = talker.pair()
    talker.must("shutdown", one, Shut.WRITE)
    asks("a mute one", one, "2 out")
    asks("the other one", other, "1 in, 2 out")
    talker.must("shutdown", other, Shut.WRITE)
    asks("one when both are mute", one, "1 in+hup, 2 out+hup, 3 hup")
    const datagrams = talker.socket(Domain.INET4, SocketType.DGRAM)
    talker.bind(datagrams, inet(PORT))
    asks("datagrams", datagrams, "2 out")
    f.equal("send of a datagram", talker.sendTo(datagrams, inet(PORT), ONE), 0)
    asks("one datagram", datagrams, "1 in, 2 out")
    f.isWhole(h)
    if (h.world.kernel.core instanceof CheckedCore)
      f.equal("polls in TypeScript", h.world.kernel.core.tally.calls.poll_oneoff!.missed, 0)
  },
  "each change of a socket ends the wait of a poll"(f) {
    const [h, waiter, other] = two(f)
    const { program } = waiter
    const listener = waiter.listener(inet(PORT))
    const client = other.socket()
    const ends = (
      what: string,
      want: string,
      asked: Asked,
      act: () => number | undefined,
    ): void => {
      const waits = onWakes(waiter, () => f.equal(what, act(), 0))
      f.equal(`poll until ${what}`, program.poll(asked), 0)
      f.equal(`poll until ${what}, the answers`, program.heard, want)
      f.equal(`poll until ${what}, waits`, waits(), 1)
    }
    ends("a connection", "1 in", toRead(listener), () => other.connect(client, inet(PORT)))
    f.equal("accept", waiter.accept(listener), 0)
    const accepted = waiter.told
    ends("bytes", "1 in", toRead(accepted), () => other.send(client, ONE))
    waiter.receives(accepted, ONE, LITTLE)
    f.equal("fill", waiter.send(accepted, ONE, 2 * PIPE_BYTES, Message.DONTWAIT), 0)
    ends("room", "1 out", toWrite(accepted), () => other.receive(client, PIPE_BYTES))
    ends("the end", "1 in", toRead(accepted), () => other.net("shutdown", client, Shut.WRITE))
    const fd = waiter.socket(Domain.INET4, SocketType.DGRAM)
    waiter.bind(fd, inet(PORT))
    const from = other.socket(Domain.INET4, SocketType.DGRAM)
    ends("a datagram", "1 in", toRead(fd), () => other.sendTo(from, inet(PORT), ONE))
    f.isWhole(h)
    if (h.world.kernel.core instanceof CheckedCore)
      f.equal("polls in TypeScript", h.world.kernel.core.tally.calls.poll_oneoff!.missed, 0)
  },
  "everybody may use a socket, and it belongs to whoever has made it"(f) {
    const h = new Hand(false)
    const [OWNER, STRANGER] = [1, 3] as const
    const ownerIs = (user: number): string => `${USERS[user]!.uid},${USERS[user]!.gid}`
    const talker = new Talker(f, h)
    talker.program.by = h.as(OWNER).task
    const HERE = inet(PORT)
    const listener = talker.listener(HERE)
    const client = talker.socket()
    f.equal("connect", talker.connect(client, HERE), 0)
    f.equal("accept4", talker.accept(listener), 0)
    const made = [listener, client, talker.told, ...talker.pair()]
    const says = (whose: string, user: number): void => {
      for (const fd of made) {
        f.equal(`fstat of ${fd}, ${whose}`, fstat(h, fd), 0)
        f.equal(`the mode of ${fd}, ${whose}`, modeOf(h), 0o777)
        f.equal(`the owner of ${fd}, ${whose}`, ownerOf(h), ownerIs(user))
      }
    }
    says("to who has made it", OWNER)
    const { uid, gid } = USERS[STRANGER]!
    const { kernel } = h.world
    setProcessWord(kernel, h.task.slot, P.Uid, uid)
    setProcessWord(kernel, h.task.slot, P.Gid, gid)
    says("when they have become somebody else", OWNER)
    f.isWhole(h)
    isFileCallInRust(f, h, "fd_filestat_ext")
  },
  "the page has a socket at the port of the name server"(f) {
    const h = new Hand(false)
    const talker = new Talker(f, h)
    setProcessWord(h.world.kernel, h.task.slot, P.IsPage, 1)
    const own = talker.socket(Domain.INET4, SocketType.STREAM)
    const address = putAddress(talker.program.place.memory!, inet(DNS_PORT))
    f.equal("bind of the page itself", talker.net("bind", own, ...address), 0)
    setProcessWord(h.world.kernel, h.task.slot, P.IsPage, 0)
    f.isWhole(h)
    isInRust(f, h, "bind")
  },
  "a thread reaches other computers through the gateway of its process"(f) {
    const [h, page, thread] = two(f)
    const { kernel } = h.world
    const slot = thread.program.by!.slot
    reachesOthersBy(kernel, h.task.slot, page.socket())
    setProcessWord(kernel, slot, P.Gateway, 0)
    const fd = thread.socket(Domain.INET4, SocketType.STREAM | TypeFlag.NONBLOCK)
    f.equal("connect", thread.connect(fd, FAR), NetErrno.INPROGRESS)
    f.isWhole(h)
    isInRust(f, h, "connect")
  },
  "a connection knows which program its other side ran when it was made"(f) {
    const h = new Hand(false)
    const server = new Talker(f, h)
    const { kernel } = h.world
    const listener = server.listener(inet(PORT))
    const client = anotherProcess(server)
    const { pid, slot } = client.program.by!
    const [OWN, OTHERS] = [2, 3] as const
    setProcessWord(kernel, h.task.slot, P.Executed, OWN)
    setProcessWord(kernel, slot, P.Executed, OTHERS)
    const fd = client.socket()
    f.equal("connect", client.connect(fd, inet(PORT)), 0)
    // It counts what the other side ran then, and not what it runs later.
    setProcessWord(kernel, slot, P.Executed, OTHERS + 1)
    f.equal("accept4", server.accept(listener), 0)
    const peerOf = (own: number): string =>
      [Socket.PeerPid, Socket.PeerImage]
        .map((word) => socketWord(kernel, h.task.slot, own, word))
        .join(", ")
    f.equal("the client", peerOf(server.told), `${pid}, ${OTHERS}`)
    for (const own of server.pair()) f.equal("a pair", peerOf(own), `${h.task.pid}, ${OWN}`)
    f.isWhole(h)
    isInRust(f, h, "accept4", "socketpair")
    isInRust(f, client.h, "connect")
  },
  "sockets that are none"(f) {
    const h = new Hand(false)
    const talker = new Talker(f, h)
    f.equal("pipe", talker.program.pipe(), 0)
    const [pipe, nothing, outside] = [0, 40, 0xffff_fff0]
    const calls: readonly (readonly [SocketName, readonly number[]])[] = [
      ["bind", [ADDRESS, 7]],
      ["listen", [1]],
      ["connect", [outside, 7]],
      ["accept4", [outside, outside, 0, outside]],
      ["getsockname", [outside, outside]],
      ["getpeername", [outside, outside]],
      ["getsockopt", [1, 3, outside, outside]],
      ["setsockopt", [1, 3, outside, 4]],
      ["send", [outside, 100, -1, RESULT]],
      ["recv", [outside, 100, -1, RESULT]],
      ["shutdown", [9]],
    ]
    for (const [name, args] of calls) {
      f.equal(`${name} of a pipe`, talker.net(name, pipe, ...args), NetErrno.NOTSOCK)
      f.equal(`${name} of nothing`, talker.net(name, nothing, ...args), Errno.BADF)
    }
    f.isWhole(h)
    isInRust(f, h, ...calls.map(([name]) => name))
  },
}

const chosen = coreNamed(process.env.LAB_CORE)
/** These look between two steps of the module, which only the build for tests lets them do. */
const NEEDS_STEPS: ReadonlySet<string> = new Set([
  "another process reads between two steps of a look",
  "another process takes a datagram between two steps",
])
/** In TypeScript the page has a method of its own for this, and in Rust it makes the call of a program. */
const ONLY_IN_RUST: ReadonlySet<string> = new Set([
  "the page has a socket at the port of the name server",
])

await chooseCore(chosen, coreFile)
const hasSteps = chosen !== Core.TYPESCRIPT && answering.isStepped
const isInTypeScript = chosen === Core.TYPESCRIPT
await runCases(
  cases,
  (name) => (NEEDS_STEPS.has(name) && !hasSteps) || (ONLY_IN_RUST.has(name) && isInTypeScript),
)
