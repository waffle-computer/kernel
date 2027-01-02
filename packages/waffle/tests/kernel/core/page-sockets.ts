/** The page's sockets in Rust and a program that talks to them, for `page.ts`. */
import { setProcessWord, endProcess } from "../processes.ts"
import { Hand } from "../../../../../lab/combined/core/cases.ts"
import { BLOCK } from "../../../kernel/abi/calls.ts"
import { FdFlag } from "../../../kernel/abi/wire.ts"
import { OptionLevel, SocketOption, TypeFlag } from "../../../kernel/abi/socket-wire.ts"
import { Domain, NetErrno, Shut, SocketType } from "../../../kernel/tables/sockets.ts"
import { Ctl, EpollBit } from "../../../kernel/tables/events.ts"
import { Socket } from "../../../kernel/tables/rows.ts"
import type { Bound, SocketLook, SocketName } from "../../../kernel/core/host-calls.ts"
import { BYTES_AT_ONCE } from "../../../kernel/core/page.ts"
import { PageFilesInRust } from "../../../kernel/core/page-files-in-rust.ts"
import { Making } from "../../../kernel/core/making.ts"
import { DentryField, Head, PAGE } from "../../../kernel/tables/store.ts"
import { makeWorld, ROWS_FOR_A_MOVE } from "../world.ts"
import { standsFor } from "./image.ts"
import { OwnPage } from "./own-page.ts"
import { queueClose } from "./queued-close.ts"
import { SocketsInRust } from "../../../kernel/core/sockets-in-rust.ts"
import { socketRows } from "../../../kernel/sockets/listening.ts"
import type { Arrived } from "../../../kernel/sockets/tables.ts"
import { Errno, F, NONE, P, USER } from "../../../kernel/tables/layout.ts"
import { Ready } from "../../../kernel/tables/process.ts"
import type { Cases, Findings } from "./findings.ts"
import { socketWord } from "./gateways.ts"
import { NAME, Page as LatePage, PATH } from "./late-page.ts"
import { coreOf, pageBeside, pageProcess } from "./page-world.ts"
import { BUFFER } from "./program.ts"
import { net, netWith } from "./programs.ts"
import { inet, putAddress, RESULT, unix, VALUE } from "./socket-steps.ts"
import { onWakes, Talker } from "./talker.ts"
import type { World } from "../world.ts"
import { secondThread } from "./relatives.ts"

/** How many rows for names nobody has. */
function freeNames({ store, at }: World): number {
  let count = at.dentries - store[Head.DENTRY_HIGH]!
  for (let name = store[Head.DENTRY_FREE]!; name !== 0; count++)
    name = store[at.dentry + name * DentryField.WORDS + DentryField.NEXT]!
  return count
}

const PORT = 5000
/** How often the program has begun a new one. */
const IMAGE = 7
const GATEWAY = 7
const FAR = inet(80, [93, 184, 216, 34])
const HERE = { domain: Domain.INET4, port: PORT }
const STREAM = { domain: Domain.INET4, type: SocketType.STREAM }
const DATAGRAMS = { domain: Domain.INET4, type: SocketType.DGRAM }
export const LOCAL = { domain: Domain.UNIX, type: SocketType.STREAM }
/** A name in `/open` for a service of the page. */
export const SERVICE: SocketName = { name: "service", uid: 0, gid: 0 }
/** The user that Linux names when it doesn't know one. */
const NOBODY = 65_534
/** On, and no time at all. */
const RESETS = Uint8Array.of(1, 0, 0, 0, 0, 0, 0, 0)
/** Each of these has a last piece of another length. */
const SIZES = [1, BYTES_AT_ONCE, BYTES_AT_ONCE + 1, 40_000] as const
/** More than a connection has room for. */
export const TOO_MUCH = 100_000
const LITTLE = 100
/** Takes several steps to write. To read it, the page copies it itself. */
const LONG = 40_000
/** More than somebody lets wait who asks for a queue of one. */
const MANY = 5

export function here<T>(answer: T | undefined): T {
  if (answer === undefined) throw new Error("no answer")
  return answer
}
/** Bytes that are different at each place of a step. */
export const pattern = (bytes: number): Uint8Array<ArrayBuffer> =>
  Uint8Array.from({ length: bytes }, (_, at) => (at * 7 + (at >> 8)) & 0xff)
/** The number of the server that this descriptor is. For a service it is the one of its file. */
const serverAt = ({ world: { kernel } }: Hand, slot: number, fd: number): number =>
  socketWord(kernel, slot, fd, Socket.Inode)
const serverOf = (h: Hand, fd: number): { readonly number: number } => ({
  number: serverAt(h, h.task.slot, fd),
})
export const isSame = (one: unknown, other: Uint8Array): boolean =>
  one instanceof Uint8Array && Buffer.compare(one, other) === 0

/** The processes that `act` wakes. */
export function wokenBy({ kernel, at }: World, act: () => void): readonly number[] {
  const wakes = (): readonly number[] =>
    Array.from({ length: at.processes }, (_, slot) => kernel.proc(slot, P.Wake))
  const before = wakes()
  act()
  return wakes().flatMap((count, slot) => (count === before[slot] ? [] : slot))
}
/** The signals that wait for a process without other threads. */
export const signalsOf = ({ kernel }: World, slot: number): number =>
  kernel.proc(slot, P.Pending) | kernel.proc(slot, P.Shared)

export class Meeting {
  readonly h = new Hand(false)
  readonly slot = pageProcess(this.h.world)
  readonly core = coreOf(pageBeside(this.h.world))
  readonly program: Talker
  readonly page: SocketsInRust
  constructor(
    readonly f: Findings,
    Page = SocketsInRust,
  ) {
    this.program = new Talker(f, this.h)
    this.page = new Page(this.core, this.slot, socketRows(this.h.world.kernel.words))
  }
  /** A socket of the page. */
  open(kind: { domain: Domain; type: SocketType }, isListener: boolean): number {
    const fd = here(this.page.open(kind, isListener))
    this.f.isTrue(`no socket: ${fd}`, fd >= 0)
    return fd
  }
  listens(most = 1): number {
    const { f, page } = this
    const fd = this.open(STREAM, true)
    f.equal("the page's bind", page.bind(fd, PORT), 0)
    f.equal("the page's listen", page.listen(fd, most), 0)
    return fd
  }
  /** The page has connected to a server of the program: the descriptors of both ends. */
  connected(): { mine: number; theirs: number } {
    const { f, page, program } = this
    const server = program.listener(inet(PORT))
    const mine = this.open(STREAM, false)
    f.equal("the page's connect", page.dial(mine, HERE, serverOf(this.h, server)), 0)
    f.equal("the program's accept", program.accept(server), 0)
    return { mine, theirs: program.told }
  }
  look(fd: number): SocketLook {
    const facts = here(this.page.look(fd))
    if (typeof facts === "number") throw new Error(`a look: ${facts}`)
    return facts
  }
  /** What the page reads, or what it hears in place of bytes. */
  reads(fd: number, most: number): Uint8Array | number {
    return this.page.read(fd, most)
  }
  received(fd: number, most: number): Arrived {
    const came = here(this.page.receive(fd, most))
    if (typeof came === "number") throw new Error(`a datagram: ${came}`)
    return came
  }
  sends(fd: number, bytes: Uint8Array): void {
    const { f, program } = this
    program.program.bytes.set(bytes, BUFFER)
    f.equal("the program's send", program.net("send", fd, BUFFER, bytes.length, 0, RESULT), 0)
    f.equal("the bytes that it sent", program.told, bytes.length)
  }
  /** The next bytes of the program. */
  takes(fd: number, most: number): Uint8Array {
    const { f, program } = this
    f.equal("the program's recv", program.net("recv", fd, BUFFER, most, 0, RESULT), 0)
    return program.program.bytes.slice(BUFFER, BUFFER + program.told)
  }
  /** The program closes it, and the other side hears that it was reset. */
  resets(fd: number): void {
    const { program } = this
    program.program.bytes.set(RESETS, VALUE)
    const { SOCKET } = OptionLevel
    program.must("setsockopt", fd, SOCKET, SocketOption.LINGER, VALUE, RESETS.length)
    this.closes(fd)
  }
  closes(fd: number): void {
    const { h, f } = this
    f.equal("the program's close", h.world.processes.close(h.task.slot, fd), 0)
  }
  /** That `act` wakes the page, and nobody else. */
  wakes(what: string, act: () => void): void {
    this.f.equal(`woken by ${what}`, wokenBy(this.h.world, act).join(), String(this.slot))
  }
}

export const PAGE_SOCKET_CASES: Cases = {
  "a program binding a socket asks the page before creating the name"(f) {
    const page = new LatePage()
    const { program } = page
    f.equal("socket", program.net("socket", Domain.UNIX, SocketType.STREAM, 0, RESULT), 0)
    const fd = program.view.getUint32(RESULT, true)
    page.act = (question) => void page.answer(question, Errno.NOENT)
    const address = putAddress(program.place.memory!, unix(PATH))
    f.equal("bind", program.net("bind", fd, ...address), 0)
    page.hasAsked(f, NAME)
    f.equal("the name is there", program.stat(PATH), 0)
    f.equal("close the socket", program.close(fd), 0)
  },
  "bytes go both ways between the page and a program's server"(f) {
    const meeting = new Meeting(f)
    const { h, page } = meeting
    const { mine, theirs } = meeting.connected()
    for (const size of SIZES) {
      const bytes = pattern(size)
      f.equal(`a write of ${size}`, page.write(mine, bytes), size)
      f.isTrue(`${size} bytes of the page`, isSame(meeting.takes(theirs, size), bytes))
      meeting.sends(theirs, bytes)
      f.isTrue(`${size} bytes of the program`, isSame(meeting.reads(mine, TOO_MUCH), bytes))
    }
    f.equal("a read of nothing", meeting.reads(mine, 1), -Errno.AGAIN)
    f.equal("the page's shutdown", page.shutdown(mine, Shut.WRITE), 0)
    f.equal("the program's end", meeting.takes(theirs, 1).length, 0)
    meeting.closes(theirs)
    f.equal("the page's end", meeting.reads(mine, 1), 0)
    f.isWhole(h)
  },
  "a write of the page says how much found room, waits, and is woken"(f) {
    const meeting = new Meeting(f)
    const { h, page } = meeting
    const { mine, theirs } = meeting.connected()
    const bytes = pattern(TOO_MUCH)
    const first = here(page.write(mine, bytes))
    f.isTrue(`not cut: ${first}`, first > BYTES_AT_ONCE && first < TOO_MUCH)
    f.equal("the next write", page.write(mine, bytes.subarray(first)), BLOCK)
    f.isTrue("a little of it", isSame(meeting.takes(theirs, LITTLE), bytes.subarray(0, LITTLE)))
    f.equal("a short one that has no room as a whole", page.write(mine, pattern(LITTLE + 1)), BLOCK)
    let came: Uint8Array = new Uint8Array(0)
    meeting.wakes("the program's recv", () => {
      came = meeting.takes(theirs, first)
    })
    f.isTrue("the first part", isSame(came, bytes.subarray(LITTLE, first)))
    const second = here(page.write(mine, bytes.subarray(first)))
    f.equal("the rest", second, TOO_MUCH - first)
    f.isTrue("the second part", isSame(meeting.takes(theirs, second), bytes.subarray(first)))
    f.isWhole(h)
  },
  "a write to a connection that the program has closed is lost, and the next one says so"(f) {
    for (const size of SIZES) {
      const meeting = new Meeting(f)
      const { h, page } = meeting
      const { mine, theirs } = meeting.connected()
      meeting.closes(theirs)
      f.equal(`a write of ${size}`, page.write(mine, pattern(size)), size)
      f.equal("the next one", page.write(mine, pattern(1)), -Errno.PIPE)
      f.isWhole(h)
    }
  },
  "the page hears of a reset once, also when a part came before it"(f) {
    for (const size of SIZES) {
      const meeting = new Meeting(f)
      const { h } = meeting
      const { mine, theirs } = meeting.connected()
      meeting.sends(theirs, pattern(size))
      meeting.resets(theirs)
      const said = [0, 0, 0].map(() => meeting.reads(mine, TOO_MUCH))
      f.isTrue(`the ${size} bytes before it`, isSame(said[0], pattern(size)))
      f.equal("the reset", said[1], -NetErrno.CONNRESET)
      f.equal("the end", said[2], 0)
      f.isWhole(h)
    }
  },
  "a reset that nobody asked for any more is not for the next socket"(f) {
    const meeting = new Meeting(f)
    const { h, slot } = meeting
    const { mine, theirs } = meeting.connected()
    meeting.sends(theirs, pattern(BYTES_AT_ONCE))
    meeting.resets(theirs)
    f.isTrue("the part before it", isSame(meeting.reads(mine, TOO_MUCH), pattern(BYTES_AT_ONCE)))
    h.world.processes.close(slot, mine)
    f.equal("the next socket", meeting.open(STREAM, false), mine)
    f.equal("its read", meeting.reads(mine, 1), -NetErrno.NOTCONN)
    f.isWhole(h)
  },
  "a program hears that the page has reset the connection"(f) {
    const meeting = new Meeting(f)
    const { h, page, slot, program } = meeting
    const { mine, theirs } = meeting.connected()
    f.equal("the option", page.resets(mine), 0)
    h.world.processes.close(slot, mine)
    const errno = program.net("recv", theirs, BUFFER, 1, 0, RESULT)
    f.equal("the program's recv", errno, NetErrno.CONNRESET)
    f.isWhole(h)
  },
  "the page connects to one server and to no other"(f) {
    const meeting = new Meeting(f)
    const { h, page, program } = meeting
    const server = serverOf(h, program.listener(inet(PORT)))
    const refused = meeting.open(STREAM, false)
    const another = { number: server.number + 1 }
    f.equal("another server", page.dial(refused, HERE, another), -NetErrno.CONNREFUSED)
    const none = { ...HERE, port: PORT + 1 }
    f.equal("no server", page.dial(refused, none, server), -NetErrno.CONNREFUSED)
    f.equal("the server", page.dial(meeting.open(STREAM, false), HERE, server), 0)
    f.isWhole(h)
  },
  "a full server lets the page wait, and wakes it"(f) {
    const meeting = new Meeting(f)
    const { h, page, program } = meeting
    const listener = program.listener(inet(PORT))
    const server = serverOf(h, listener)
    const dial = (): number => here(page.dial(meeting.open(STREAM, false), HERE, server))
    let said = 0
    for (let tries = 0; said === 0 && tries < 10; tries++) said = dial()
    f.equal("a connect without room", said, BLOCK)
    meeting.wakes("the program's accept", () => void program.accept(listener))
    f.equal("a connect with room", dial(), 0)
    f.isWhole(h)
  },
  "the page knows who has connected, and that somebody has ended"(f) {
    const meeting = new Meeting(f)
    const { h, page, program } = meeting
    const { kernel } = h.world
    const { slot, pid } = h.task
    setProcessWord(kernel, slot, P.Uid, 1000)
    setProcessWord(kernel, slot, P.Gid, 100)
    setProcessWord(kernel, slot, P.Gateway, GATEWAY)
    setProcessWord(kernel, slot, P.Executed, IMAGE)
    const listener = meeting.listens()
    f.equal("nobody yet", page.accept(listener), -Errno.AGAIN)
    f.equal("the program's connect", program.connect(program.socket(), inet(PORT)), 0)
    const fd = here(page.accept(listener))
    const whoOf = (): string => {
      const { pid, image, uid, gid, gateway } = meeting.look(fd)
      return [pid, image, uid, gid, gateway].join()
    }
    const known = [pid, IMAGE, 1000, 100, GATEWAY].join()
    f.equal("who it is", whoOf(), known)
    f.equal("whether it is gone before", meeting.look(fd).isGone, false)
    endProcess(kernel, slot, 0)
    const isThere = kernel.find(pid) !== NONE
    f.equal("who it was", whoOf(), isThere ? known : [pid, IMAGE, 1000, 100, 0].join())
    f.equal("whether it is gone", meeting.look(fd).isGone, true)
  },
  "nobody is at the other end of a socket that has not been told of one"(f) {
    const meeting = new Meeting(f)
    const { h, page, program } = meeting
    const { kernel } = h.world
    const isNobody = (what: string, fd: number): void => {
      const { pid, image, uid, gid, gateway } = meeting.look(fd)
      f.equal(what, [pid, image, uid, gid, gateway].join(), [0, 0, NOBODY, NOBODY, 0].join())
    }
    const server = serverOf(h, program.listener(inet(PORT)))
    const mine = meeting.open(STREAM, false)
    isNobody("not connected yet", mine)
    f.equal("the page's connect", page.dial(mine, HERE, server), 0)
    isNobody("connected to a server of TCP", mine)
    const refused = meeting.open(STREAM, false)
    const none = { ...HERE, port: PORT + 1 }
    f.equal("no server", page.dial(refused, none, server), -NetErrno.CONNREFUSED)
    isNobody("refused", refused)
    const listener = meeting.open(STREAM, true)
    f.equal("the page's bind", page.bind(listener, PORT + 2), 0)
    f.equal("the page's listen", page.listen(listener, 1), 0)
    isNobody("a listener of TCP", listener)
    setProcessWord(kernel, h.task.slot, P.Uid, 1000)
    const client = program.socket()
    f.equal("the program's connect", program.connect(client, inet(PORT + 2)), 0)
    const known = here(page.accept(listener))
    f.equal("somebody is known", meeting.look(known).uid, 1000)
    const rowOf = (fd: number): number => kernel.fileWord(kernel.file(meeting.slot, fd), F.Target)
    const row = rowOf(known)
    meeting.closes(client)
    f.equal("the page's close", h.world.processes.close(meeting.slot, known), 0)
    // The lowest free row comes first, and there are few below it.
    const next = Array.from({ length: MANY }, () => meeting.open(STREAM, false))
    const again = next.find((fd) => rowOf(fd) === row)
    if (again === undefined) throw new Error("the row was not used again")
    isNobody("a row that is used again", again)
    f.isWhole(h)
  },
  "datagrams come whole or cut, with whoever sent them"(f) {
    const meeting = new Meeting(f)
    const { h, page, program } = meeting
    setProcessWord(h.world.kernel, h.task.slot, P.Gateway, GATEWAY)
    const fd = meeting.open(DATAGRAMS, true)
    f.equal("the page's bind", page.bind(fd, PORT), 0)
    f.equal("nothing yet", page.receive(fd, BYTES_AT_ONCE), -Errno.AGAIN)
    const own = program.socket(Domain.INET4, SocketType.DGRAM)
    for (const [byte, most] of [
      [1, BYTES_AT_ONCE],
      [2, 100],
      [3, 99],
    ] as const) {
      f.equal("the program's datagram", program.sendTo(own, inet(PORT), byte), 0)
      const came = meeting.received(fd, most)
      const bytes = Math.min(100, most)
      f.isTrue(`datagram ${byte}`, isSame(came.bytes, new Uint8Array(bytes).fill(byte)))
      f.equal(`original length of ${byte}`, came.length, 100)
      f.equal(`the gateway of ${byte}`, came.gateway, GATEWAY)
      f.equal(`the answer to ${byte}`, page.send(fd, pattern(50), came), 50)
      f.isTrue(`what the program gets for ${byte}`, isSame(meeting.takes(own, 100), pattern(50)))
    }
    const lost = { ...HERE, port: PORT + 1 }
    f.equal("to nobody", page.send(fd, pattern(1), lost), 1)
    // Behind the page's room is that of others.
    const tooLong = page.send(fd, pattern(BYTES_AT_ONCE + 1), lost)
    f.equal("one that is too long", tooLong, -NetErrno.MSGSIZE)
    f.equal("room for more", page.receive(fd, BYTES_AT_ONCE + 1), -Errno.AGAIN)
    f.equal("whether somebody has this port", page.isSending(PORT), true)
    f.equal("whether somebody has the next one", page.isSending(PORT + 1), false)
    f.isWhole(h)
  },
  "the page truncates a datagram to its buffer even when asked for more"(f) {
    const meeting = new Meeting(f)
    const { h, page, program } = meeting
    const fd = meeting.open(DATAGRAMS, true)
    f.equal("the page's bind", page.bind(fd, PORT), 0)
    const own = program.socket(Domain.INET4, SocketType.DGRAM)
    const size = BYTES_AT_ONCE + 1
    const byte = 7
    f.equal("send one extra byte", program.sendTo(own, inet(PORT), byte, size), 0)
    const came = meeting.received(fd, size)
    f.isTrue("the part that fits", isSame(came.bytes, new Uint8Array(BYTES_AT_ONCE).fill(byte)))
    f.equal("the original length", came.length, size)
    f.equal("the rest was discarded", page.receive(fd, size), -Errno.AGAIN)
    f.isWhole(h)
  },
  "a datagram that comes after the look has its sender too"(f) {
    let arrive = (): void => {}
    class Later extends SocketsInRust {
      override look(fd: number): SocketLook | number {
        const seen = super.look(fd)
        arrive()
        return seen
      }
    }
    const meeting = new Meeting(f, Later)
    const { h, page, program } = meeting
    setProcessWord(h.world.kernel, h.task.slot, P.Gateway, GATEWAY)
    const fd = meeting.open(DATAGRAMS, true)
    f.equal("the page's bind", page.bind(fd, PORT), 0)
    const own = program.socket(Domain.INET4, SocketType.DGRAM)
    arrive = () => {
      arrive = () => {}
      program.sendTo(own, inet(PORT), 5)
    }
    const came = meeting.received(fd, BYTES_AT_ONCE)
    f.equal("its first byte", came.bytes[0], 5)
    f.equal("its gateway", came.gateway, GATEWAY)
    f.equal("nothing is left", page.receive(fd, BYTES_AT_ONCE), -Errno.AGAIN)
    f.isWhole(h)
  },
  "a gateway keeps all who wait for it, however many come at once"(f) {
    const meeting = new Meeting(f)
    const { h, page, program } = meeting
    const gateway = meeting.open(STREAM, true)
    setProcessWord(h.world.kernel, h.task.slot, P.Gateway, here(page.openGateway(gateway)))
    for (let i = 0; i < MANY; i++) {
      const own = program.socket(Domain.INET4, SocketType.STREAM | TypeFlag.NONBLOCK)
      f.equal(`connect ${i}`, program.connect(own, FAR), NetErrno.INPROGRESS)
    }
    for (let i = 0; i < MANY; i++) f.isTrue(`accept ${i}`, here(page.accept(gateway)) >= 0)
    f.equal("nobody is left", page.accept(gateway), -Errno.AGAIN)
    f.isWhole(h)
  },
  "a gateway takes a connection to another computer, and says what became of it"(f) {
    for (const errno of [0, NetErrno.CONNREFUSED]) {
      const meeting = new Meeting(f)
      const { h, page, slot, program } = meeting
      const { kernel } = h.world
      const gateway = meeting.open(STREAM, true)
      const number = here(page.openGateway(gateway))
      f.isTrue(`the gateway's number: ${number}`, number > 0)
      setProcessWord(kernel, h.task.slot, P.Gateway, number)
      const own = program.socket(Domain.INET4, SocketType.STREAM | TypeFlag.NONBLOCK)
      f.equal("the program's connect", program.connect(own, FAR), NetErrno.INPROGRESS)
      const fd = here(page.accept(gateway))
      const { host, port } = meeting.look(fd)
      f.equal("where to", [...host, port].join(), "93,184,216,34,80")
      f.equal("the page's word", page.settle(fd, errno), 0)
      const heard = program.option(own, SocketOption.ERROR)
      f.equal("what the program hears", heard, errno)
      if (errno === 0) {
        f.equal("its next connect", program.connect(own, FAR), 0)
        f.equal("the one after that", program.connect(own, FAR), NetErrno.ISCONN)
      }
      f.equal("the gateway's close", h.world.processes.close(slot, fd), 0)
      // This one gets the row that the gateway's end had, and the first one has nothing to do with that any more.
      const next = program.socket(Domain.INET4, SocketType.STREAM | TypeFlag.NONBLOCK)
      f.equal("another connect", program.connect(next, FAR), NetErrno.INPROGRESS)
      meeting.closes(own)
      f.equal("the page's word for it", page.settle(here(page.accept(gateway)), 0), 0)
      f.equal("what the program hears of it", program.option(next, SocketOption.ERROR), 0)
      f.isWhole(h)
    }
  },
  "the page's word wakes a program that waits for its connection to another computer"(f) {
    for (const errno of [0, NetErrno.CONNREFUSED]) {
      const meeting = new Meeting(f)
      const { h, page, program } = meeting
      const gateway = meeting.open(STREAM, true)
      setProcessWord(h.world.kernel, h.task.slot, P.Gateway, here(page.openGateway(gateway)))
      const fd = program.socket()
      const other = secondThread(h)
      onWakes(
        program,
        () => {
          f.equal("set O_NONBLOCK", h.world.by.setFlags(other, fd, FdFlag.NONBLOCK), 0)
          h.world.kernel.starve(false)
        },
        () => void page.settle(here(page.accept(gateway)), errno),
      )
      f.equal("the program's connect", program.connect(fd, FAR), errno)
      f.isWhole(h)
    }
  },
  "a service can bind when a closed file holds the last row that a new name may take"(f) {
    const world = makeWorld(true, 256, 32, 256)
    const h = new Hand(true).with(world)
    const { root, store, at, kernel } = world
    const directory = "/open/d"
    root.mount(directory)
    const path = directory + "/gone"
    const source = standsFor(0)
    world.make([{ kind: Making.LATER, path, mode: 0o644, size: PAGE, source }])
    const slot = pageProcess(world)
    const page = new OwnPage(world)
    const sockets = new SocketsInRust(page.core, slot, socketRows(kernel.words))
    const fd = here(sockets.open(LOCAL, true))
    f.isTrue("a socket", fd >= 0)
    const handle = here(page.rust.hold(world.rowOf(path), source))
    f.isTrue("a pending source", handle > 0)
    f.equal("unlink", root.unlink(path), 0)
    // Fill the shared table on the saved volume. The service itself is below
    // the in-memory quota, but still needs a physical row for its name.
    for (let i = 0; i < at.dentries; i++) {
      if (freeNames(world) === ROWS_FOR_A_MOVE) break
      f.equal("another name", root.link("/open/a", "/open/alias-" + i), 0)
    }
    f.equal("no row for a new name", freeNames(world), ROWS_FOR_A_MOVE)
    const from = world.rowOf(directory)
    queueClose(page, handle)
    const { answer, inode } = page.rust.bindSocket({ slot, fd }, from, SERVICE)
    f.equal("bind without waiting for the disk", answer, 0)
    f.equal("released the source", store[Head.DYING], 0)
    f.equal(
      "the new name identifies the socket",
      -root.look(directory + "/" + SERVICE.name).ino,
      inode,
    )
    f.equal("the socket identifies its file", serverAt(h, slot, fd), inode)
    f.isWhole(h)
  },
  "a service has the name of one file, and programs reach it there"(f) {
    const meeting = new Meeting(f)
    const { core, h, page, program, slot } = meeting
    const { root } = h.world
    const files = new PageFilesInRust(core)
    const bind = (fd: number, name: SocketName): Bound =>
      files.bindSocket({ slot, fd }, h.world.rowOf("/open"), name)
    const service = meeting.open(LOCAL, true)
    const { answer, inode } = bind(service, SERVICE)
    f.equal("its name", answer, 0)
    f.equal("the number of its file", serverAt(h, slot, service), inode)
    const { uid, gid, mode } = root.look("/open/service")
    f.equal("whose file it is, and for whom", [uid, gid, mode].join(), [0, 0, 0o600].join())
    f.equal("one more name", bind(service, { ...SERVICE, name: "more" }).answer, -Errno.INVAL)
    f.equal("a file with that name", root.isThere("/open/more"), false)
    f.equal("listen", page.listen(service, 1), 0)
    const client = program.socket(Domain.UNIX)
    f.equal("a program's connect", program.connect(client, unix("/open/service")), 0)
    f.isTrue("nobody has come", page.accept(service) >= 0)
    const other = meeting.open(LOCAL, true)
    f.equal("the same name", bind(other, SERVICE).answer, -NetErrno.ADDRINUSE)
    const ofUser = { name: "theirs", uid: USER, gid: USER }
    const kept = files.bindSocket({ slot, fd: other }, h.world.rowOf("/open/e"), ofUser)
    f.equal("one of somebody who may make none there", kept.answer, -Errno.ACCES)
    // Programs ask the page for a name that is missing there. The page doesn't ask itself for one that it is about to make.
    h.world.root.awaitNames("/open")
    const late = bind(meeting.open(LOCAL, true), { ...SERVICE, name: "late" })
    f.equal("one where names come later", late.answer, 0)
    f.isTrue("the number of its file", late.inode !== 0 && late.inode !== inode)
    const internet = bind(meeting.open(STREAM, true), { ...SERVICE, name: "internet" })
    f.equal("one of the internet", internet.answer, -NetErrno.AFNOSUPPORT)
    f.isWhole(h)
  },
  "news is told until there is no more, and then the next one wakes the page"(f) {
    const meeting = new Meeting(f)
    const { h, page, program } = meeting
    const told: number[] = []
    const news = (): number | undefined => page.news((fd) => told.push(fd))
    f.isTrue("no news", page.openNews() >= 0)
    const listener = meeting.listens(MANY)
    f.equal("a watch", page.watch(listener, Ctl.ADD, Ready.In | EpollBit.ET), 0)
    f.equal("nothing yet", news(), 0)
    const comes = (): void => {
      const client = program.socket()
      f.equal("the program's connect", program.connect(client, inet(PORT)), 0)
    }
    meeting.wakes("the first one", comes)
    f.equal("how many", news(), 1)
    // The page has not asked again, and hears of this one all the same.
    meeting.wakes("the second one", comes)
    f.equal("how many then", news(), 1)
    f.equal("of whom", told.join(), [listener, listener].join())
    f.equal("a watch of nothing", page.watch(50, Ctl.ADD, Ready.In), -Errno.BADF)
    f.isWhole(h)
  },
  "a descriptor that is none, and one that is no socket"(f) {
    const meeting = new Meeting(f)
    const { h, page, slot } = meeting
    const [from] = h.world.processes.pipe(slot)
    for (const [fd, errno] of [
      [50, Errno.BADF],
      [from, NetErrno.NOTSOCK],
    ] as const) {
      f.equal(`look ${fd}`, page.look(fd), -errno)
      f.equal(`listen ${fd}`, page.listen(fd, 1), -errno)
      f.equal(`gateway ${fd}`, page.openGateway(fd), -errno)
      f.equal(`settle ${fd}`, page.settle(fd, 0), -errno)
      f.equal(`dial ${fd}`, page.dial(fd, HERE, { number: 1 }), -errno)
      f.equal(`accept ${fd}`, page.accept(fd), -errno)
    }
    f.equal("read 50", page.read(50, 1), -Errno.BADF)
    f.equal("write 50", page.write(50, pattern(1)), -Errno.BADF)
    f.isWhole(h)
  },
}

/** What `page.ts` stops at every step: how a program and the page prepare it, and the call of the page, whose socket is 0. */
export interface SocketStop {
  prepare(page: SocketsInRust, h: Hand): void
  call(page: SocketsInRust, h: Hand): unknown
  /** It takes the lock several times, and leaves what is done by then. */
  readonly several?: boolean
}
/** Descriptor 0 of the program is the server. */
const dial = (page: SocketsInRust, h: Hand): number => page.dial(0, HERE, serverOf(h, 0))
function besideServer(page: SocketsInRust, h: Hand): void {
  net(h, "socket", Domain.INET4, SocketType.STREAM, 0, RESULT)
  netWith(h, "bind", 0, inet(PORT))
  net(h, "listen", 0, 1)
  page.open(STREAM, false)
}
/** Descriptor 1 of the program is the other end. */
function connected(page: SocketsInRust, h: Hand): void {
  besideServer(page, h)
  dial(page, h)
  net(h, "accept4", 0, 0, 0, 0, RESULT)
}
export const PAGE_SOCKET_STOPS: Readonly<Record<string, SocketStop>> = {
  "connect to a server": { prepare: besideServer, call: dial },
  "accept a connection": {
    prepare(page, h) {
      page.open(STREAM, true)
      page.bind(0, PORT)
      page.listen(0, 1)
      net(h, "socket", Domain.INET4, SocketType.STREAM, 0, RESULT)
      netWith(h, "connect", 0, inet(PORT))
    },
    call: (page) => page.accept(0),
  },
  "write into a connection": { prepare: connected, call: (page) => page.write(0, pattern(100)) },
  "read from a connection": {
    prepare(page, h) {
      connected(page, h)
      net(h, "send", 1, BUFFER, 100, 0, RESULT)
    },
    call: (page) => page.read(0, 100),
  },
  "write much into a connection": {
    prepare: connected,
    call: (page) => page.write(0, pattern(LONG)),
    several: true,
  },
  "read much from a connection": {
    prepare(page, h) {
      connected(page, h)
      net(h, "send", 1, BUFFER, LONG, 0, RESULT)
    },
    call: (page) => page.read(0, LONG),
  },
  "receive a datagram": {
    prepare(page, h) {
      page.open(DATAGRAMS, true)
      page.bind(0, PORT)
      net(h, "socket", Domain.INET4, SocketType.DGRAM, 0, RESULT)
      netWith(h, "sendto", 0, inet(PORT), BUFFER, 100, 0)
    },
    call: (page) => page.receive(0, 100),
  },
}
