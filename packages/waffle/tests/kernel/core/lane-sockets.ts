/**
 * Sockets, `poll` and terminals of programs behind lanes, as `lane-calls.ts` has the other calls. Addresses and values go straight
 * between the window and the stage, and only lengths and results are in the room. Between a wait and the rest of its call others use
 * the room, so each case puts something else there.
 *
 * `LAB_CORE=rust bun packages/waffle/tests/kernel/core/lane-sockets.ts [CASE...]`
 */
import {
  Message,
  OptionLevel,
  RING_BYTES,
  SocketOption,
  TIMEVAL_BYTES,
} from "../../../kernel/abi/socket-wire.ts"
import { Clock, EAGAIN, EINTR } from "../../../kernel/abi/wire.ts"
import { Domain, SocketType } from "../../../kernel/tables/sockets.ts"
import { Ioctl } from "../../../kernel/tables/termios.ts"
import { AREA } from "../../../kernel/core/area.ts"
import { ofShared } from "../../../store/clock.ts"
import { Errno, P, Signal } from "../../../kernel/tables/layout.ts"
import { MaskChange } from "../../../kernel/tables/process.ts"
import {
  areOf,
  busyAt,
  type Behind,
  BUFFER,
  counted,
  isSame,
  Lanes,
  MASK,
  NET,
  OUT,
  OWN,
  PROC,
  RAN,
  RAN_AND_RESTARTS,
  SECRET,
  WASI,
} from "./behind-lanes.ts"
import { coreFile } from "./files.ts"
import { type Case, type Cases, type Findings, runCases } from "./findings.ts"
import { answersAt, type Asked, inTime, putQuestions, toRead } from "./polling.ts"
import { inet, type SocketName } from "./socket-steps.ts"
import "./sockets.ts"
import { chooseCore } from "./version.ts"
import { raw } from "./with-terminals.ts"

/** Where a program has its things in the window, besides those of `behind-lanes.ts`. */
const [ROOM, FLAGS, COUNT, ADDRESS, VALUE, ASKED, TOLD] = [
  10496, 10500, 10504, 10560, 10688, 12288, 14336,
]
/** The room for an address, and more than one needs. */
const LONG_ROOM = 64
const [HERE, THERE] = [inet(5000), inet(5001)]
/** What one step of a message has. */
const STEP = AREA.STAGE_BYTES
const LITTLE = 30
const LIMIT_MS = 3
const TIMER_MS = 50
const TIMER_BYTES = 32
const [WINDOW_ROWS, WINDOW_COLUMNS] = [33, 101]
const HUP_BIT = 1n << BigInt(Signal.HUP - 1)

/** A program that talks. The calls that must work say so themselves. */
class Talker {
  constructor(
    private readonly f: Findings,
    readonly lanes: Lanes,
    readonly behind: Behind,
  ) {}
  get view(): DataView {
    return this.behind.view
  }
  get bytes(): Uint8Array {
    return this.behind.bytes
  }
  /** The first number that a call has told. */
  get told(): number {
    return this.behind.out
  }
  net(name: SocketName, ...args: readonly number[]): number | Promise<number> {
    return this.behind.call(NET, name, ...args)
  }
  must(name: SocketName, ...args: readonly number[]): void {
    this.f.equal(`${name}(${args.join()})`, this.net(name, ...args), 0)
  }
  async mustEnd(what: string, answer: number | Promise<number>, want = 0): Promise<void> {
    this.f.equal(what, await this.lanes.through(answer), want)
  }
  put(address: Uint8Array): readonly [at: number, bytes: number] {
    this.bytes.set(address, ADDRESS)
    return [ADDRESS, address.length]
  }
  /** Where the next address goes. */
  room(bytes = LONG_ROOM): readonly [at: number, bytesAt: number] {
    this.bytes.fill(OWN, ADDRESS, ADDRESS + LONG_ROOM)
    this.view.setUint32(ROOM, bytes, true)
    return [ADDRESS, ROOM]
  }
  /** The address that a call has told. */
  get address(): string {
    return this.bytes.slice(ADDRESS, ADDRESS + this.view.getUint32(ROOM, true)).join()
  }
  socket(type: number = SocketType.STREAM): number {
    this.must("socket", Domain.INET4, type, 0, OUT)
    return this.told
  }
  /** A socket with this address, for connections or for datagrams. */
  at(address: Uint8Array, type = SocketType.STREAM): number {
    const fd = this.socket(type)
    this.must("bind", fd, ...this.put(address))
    return fd
  }
  listener(address: Uint8Array, backlog: number): number {
    const fd = this.at(address)
    this.must("listen", fd, backlog)
    return fd
  }
  pair(): readonly [number, number] {
    this.must("socketpair", Domain.UNIX, SocketType.STREAM, 0, OUT)
    return [this.told, this.view.getUint32(OUT + 4, true)]
  }
  connect(fd: number, address: Uint8Array): number | Promise<number> {
    return this.net("connect", fd, ...this.put(address))
  }
  accept(fd: number): number | Promise<number> {
    return this.net("accept4", fd, ...this.room(), 0, OUT)
  }
  send(fd: number, bytes: Uint8Array, flags = 0): number | Promise<number> {
    this.bytes.set(bytes, BUFFER)
    return this.net("send", fd, BUFFER, bytes.length, flags, OUT)
  }
  receive(fd: number, bytes: number, flags = 0): number | Promise<number> {
    return this.net("recv", fd, BUFFER, bytes, flags, OUT)
  }
  /** A message with all that there is to know about it. */
  receiveAll(fd: number, bytes: number): number | Promise<number> {
    for (const at of [FLAGS, COUNT]) this.view.setUint32(at, OWN, true)
    const message = [fd, BUFFER, bytes, 0] as const
    return this.net("recvmsg", ...message, ...this.room(), 0, 0, OUT, FLAGS, COUNT)
  }
  /** What a receive has put down. */
  get came(): Uint8Array {
    return this.bytes.slice(BUFFER, BUFFER + this.told)
  }
  /** The questions go into the window anew, as every program puts them there. */
  poll(...asked: readonly Asked[]): number | Promise<number> {
    putQuestions(this.view, ASKED, asked)
    return this.behind.call(WASI, "poll_oneoff", ASKED, TOLD, asked.length, OUT)
  }
  /** `poll` with no signal blocked. */
  pollOpen(...asked: readonly Asked[]): number | Promise<number> {
    putQuestions(this.view, ASKED, asked)
    this.view.setBigUint64(MASK, 0n, true)
    return this.behind.call(PROC, "ppoll", ASKED, TOLD, asked.length, OUT, MASK)
  }
  get answers(): string {
    return answersAt(this.view, TOLD, this.told).join()
  }
  /** With a value, or a place for the answer. */
  ioctl(fd: number, request: Ioctl, value: Uint8Array | number): number | Promise<number> {
    if (typeof value === "number") return this.behind.call(PROC, "tty_ioctl", fd, request, value)
    this.bytes.set(value, VALUE)
    return this.behind.call(PROC, "tty_ioctl", fd, request, VALUE)
  }
  terminal(): readonly [master: number, slave: number] {
    this.f.equal("tty_openpt", this.behind.call(PROC, "tty_openpt", 0, OUT), 0)
    const master = this.told
    this.f.equal("unlock", this.ioctl(master, Ioctl.TIOCSPTLCK, new Uint8Array(4)), 0)
    const peer = this.behind.call(PROC, "tty_open_peer", master, 0, OUT)
    this.f.equal("tty_open_peer", peer, 0)
    return [master, this.told]
  }
}
interface Two {
  readonly lanes: Lanes
  readonly first: Talker
  /** A child, which begins with the files that the first one has by then. */
  readonly second: Talker
  /** The two ends of a connection that both have. */
  readonly one: number
  readonly other: number
  /** Somebody else uses the room. */
  readonly disturb: () => void
  /** Nothing went on to TypeScript, and nothing is wrong with the tables. */
  readonly isOver: () => void
}
function two(f: Findings): Two {
  const lanes = new Lanes()
  const first = new Talker(f, lanes, lanes.program())
  const [one, other] = first.pair()
  const second = new Talker(f, lanes, lanes.child())
  const disturb = (): void => void lanes.room.fill(SECRET)
  const isOver = (): void => {
    f.equal("calls in TypeScript", lanes.missed.join(), "")
    f.isWhole(lanes.h)
  }
  return { lanes, first, second, one, other, disturb, isOver }
}
/** Two that send datagrams to each other. */
function datagrams({ first, second }: Two): readonly [here: number, there: number] {
  const [here, there] = [first.at(HERE, SocketType.DGRAM), second.at(THERE, SocketType.DGRAM)]
  first.must("connect", here, ...first.put(THERE))
  second.must("connect", there, ...second.put(HERE))
  return [here, there]
}
const word = (value: number): Uint8Array => new Uint8Array(Uint32Array.of(value).buffer)
const isPending = (answer: number | Promise<number>): boolean => typeof answer !== "number"

const cases: Cases = {
  "an address goes where the program has room for it, and no further"(f) {
    const both = two(f)
    const { first, disturb, isOver } = both
    const [here] = datagrams(both)
    const names = { getsockname: HERE, getpeername: THERE } as const
    for (const [name, address] of Object.entries(names))
      for (const room of [0, 3, address.length, LONG_ROOM]) {
        const what = `${name} with room for ${room} bytes`
        disturb()
        first.must(name as keyof typeof names, here, ...first.room(room))
        const told = Math.min(room, address.length)
        const area = first.bytes.subarray(ADDRESS, ADDRESS + LONG_ROOM)
        f.equal(`${what}: the length`, first.view.getUint32(ROOM, true), address.length)
        f.isTrue(`${what}: the address`, isSame(area.subarray(0, told), address.subarray(0, told)))
        f.isTrue(`${what}: what is behind it`, areOf(area.subarray(told), OWN))
      }
    isOver()
  },
  async "accept waits for whoever connects and tells the address"(f) {
    const { first, second, disturb, isOver } = two(f)
    const listener = first.listener(HERE, 1)
    const accepting = first.accept(listener)
    f.isTrue("it waits", isPending(accepting))
    disturb()
    const client = second.socket()
    await second.mustEnd("connect", second.connect(client, HERE))
    disturb()
    await first.mustEnd("accept", accepting)
    const made = first.told
    second.must("getsockname", client, ...second.room())
    f.equal("who came", first.address, second.address)
    await second.mustEnd("send", second.send(client, counted(LITTLE)))
    await first.mustEnd("receive", first.receive(made, 100))
    f.isTrue("the bytes", isSame(first.came, counted(LITTLE)))
    isOver()
  },
  async "a connect that waits for room at the listener is made once"(f) {
    const { lanes, first, second, disturb, isOver } = two(f)
    const listener = first.listener(HERE, 1)
    let [made, connecting]: [number, number | Promise<number>] = [0, 0]
    while (!isPending(connecting)) {
      f.equal("a connect before the listener is full", connecting, 0)
      connecting = second.connect(second.socket(), HERE)
      made++
    }
    disturb()
    await lanes.settle()
    await first.mustEnd("the first accept", first.accept(listener))
    await second.mustEnd("the last connect", connecting)
    first.must("listen", listener, 0)
    f.isTrue(`${made} connections`, made > 1)
    // It asks each time whether somebody is there.
    const quick = async (): Promise<string> => {
      const asked = await lanes.through(first.poll(toRead(listener), inTime(Clock.MONOTONIC, 0)))
      return `${asked} ${first.answers}`
    }
    for (let i = 1; i < made; i++) {
      f.equal(`before accept ${i}`, await quick(), "0 1 in")
      await first.mustEnd(`accept ${i}`, first.accept(listener))
    }
    f.equal("after the last one", await quick(), "0 2 time")
    isOver()
  },
  // Made from the start again, it would send its first part twice.
  async "a message that goes out in parts is sent once"(f) {
    const { lanes, first, second, one, other, disturb, isOver } = two(f)
    const all = counted(RING_BYTES + 3 * STEP + 5)
    const names = { send: [], sendto: [0, 0], sendmsg: [0, 0, 0, 0] } as const
    for (const [name, to] of Object.entries(names)) {
      first.bytes.set(all, BUFFER)
      const message = [one, BUFFER, all.length, 0] as const
      const sending = first.net(name as keyof typeof names, ...message, ...to, OUT)
      f.isTrue(`${name} waits`, isPending(sending))
      const came: Uint8Array[] = []
      let bytes = 0
      while (bytes < all.length) {
        disturb()
        await second.mustEnd("receive", second.receive(other, 5000))
        came.push(second.came)
        bytes += second.told
        await lanes.settle()
      }
      await first.mustEnd(name, sending)
      f.equal(`${name}: its count`, first.told, all.length)
      f.isTrue(`${name}: the bytes come in order`, isSame(Buffer.concat(came), all))
      const more = second.receive(other, 1, Message.DONTWAIT)
      await second.mustEnd(`${name}: nothing comes after that`, more, EAGAIN)
    }
    isOver()
  },
  async "a receive that wants everything goes on behind what has come"(f) {
    const { lanes, first, second, one, other, disturb, isOver } = two(f)
    const all = counted(3 * STEP)
    const receiving = first.receive(one, all.length, Message.WAITALL)
    f.isTrue("it waits", isPending(receiving))
    const ends = [3000, STEP + 3001, all.length]
    for (const [index, end] of ends.entries()) {
      disturb()
      await second.mustEnd("send", second.send(other, all.subarray(ends[index - 1] ?? 0, end)))
      await lanes.settle()
    }
    await first.mustEnd("receive", receiving)
    f.equal("its count", first.told, all.length)
    f.isTrue("the bytes", isSame(first.came, all))

    first.behind.handle(Signal.HUP, () => {})
    await second.mustEnd("send", second.send(other, counted(LITTLE)))
    const cut = first.receive(one, all.length, Message.WAITALL)
    f.isTrue("it waits for more", isPending(cut))
    await lanes.settle()
    void second.behind.kill(first.behind.pid, Signal.HUP)
    await first.mustEnd("a handler ends it with its part", cut)
    f.equal("the count of that", first.told, LITTLE)
    f.isTrue("the bytes of that", isSame(first.came, counted(LITTLE)))
    isOver()
  },
  async "a datagram goes the way of read and write too"(f) {
    const both = two(f)
    const { first, second, disturb, isOver } = both
    const [here, there] = datagrams(both)
    const all = counted(STEP + LITTLE)
    second.bytes.set(all, BUFFER)
    const pieces = second.behind.list([BUFFER, LITTLE], [BUFFER + LITTLE, STEP])
    await second.mustEnd("write", second.behind.call(WASI, "fd_write", there, ...pieces, OUT))
    f.equal("its count", second.told, all.length)
    await first.mustEnd("read", first.behind.read(here, 2 * STEP))
    f.equal("as much as was sent", first.told, all.length)
    f.isTrue("the bytes", isSame(first.came, all))
    const reading = first.behind.read(here, 100)
    f.isTrue("the next one waits", isPending(reading))
    disturb()
    await second.mustEnd("write again", second.behind.write(there, counted(LITTLE)))
    await first.mustEnd("the next one", reading)
    f.isTrue("its bytes", isSame(first.came, counted(LITTLE)))
    isOver()
  },
  // Without a stack a call can't wait for the lock, once it has begun. No signal ends any of these.
  async "a long datagram takes several steps while others have the lock"(f) {
    const both = two(f)
    const { lanes, first, second, isOver } = both
    const [here, there] = datagrams(both)
    const STEPS = 4
    // Behind a lane `send` and `receive` first try a step that may not wait, and then begin anew.
    const FIRST_TRY = 1
    const all = counted((STEPS - 1) * STEP + LITTLE)
    const ways = [
      [
        "send",
        STEPS + FIRST_TRY,
        () => second.send(there, all),
        () => first.receive(here, all.length),
      ],
      [
        "write",
        STEPS,
        () => second.behind.write(there, all),
        () => first.behind.read(here, all.length),
      ],
    ] as const
    for (const call of ["send", "receive"])
      for (const [name, steps, send, receive] of ways) {
        const what = `${name} while others have the lock for ${call}`
        const waits = busyAt(lanes, call)
        await second.mustEnd(what, send())
        await first.mustEnd(`${what}, and the receive`, receive())
        f.equal(`${what}: steps that waited for the lock`, waits(), steps)
        f.isTrue(`${what}: the bytes`, isSame(first.came, all))
      }
    isOver()
  },
  async "a receive waits for a datagram and tells all about it"(f) {
    const { first, second, disturb, isOver } = two(f)
    const here = first.at(HERE, SocketType.DGRAM)
    const receiving = first.receiveAll(here, LITTLE)
    f.isTrue("it waits", isPending(receiving))
    disturb()
    const there = second.at(THERE, SocketType.DGRAM)
    second.bytes.set(counted(100), BUFFER)
    second.must("sendto", there, BUFFER, 100, 0, ...second.put(HERE), OUT)
    f.equal("how many go out", second.told, 100)
    disturb()
    await first.mustEnd("receive", receiving)
    f.equal("its count", first.told, LITTLE)
    f.isTrue("the bytes", isSame(first.came, counted(LITTLE)))
    f.equal("who has sent it", first.address, THERE.join())
    f.equal("that it was longer", first.view.getUint32(FLAGS, true), Message.TRUNC)
    f.equal("the open files that came with it", first.view.getUint32(COUNT, true), 0)
    isOver()
  },
  async "a value goes to its option and comes back, and a receive ends in time"(f) {
    const { first, second, one, other, disturb, isOver } = two(f)
    const limit = new Uint8Array(TIMEVAL_BYTES)
    new DataView(limit.buffer).setBigInt64(8, BigInt(LIMIT_MS * 1000), true)
    const option = [one, OptionLevel.SOCKET, SocketOption.RCVTIMEO] as const
    first.bytes.set(limit, VALUE)
    disturb()
    first.must("setsockopt", ...option, VALUE, TIMEVAL_BYTES)
    first.bytes.fill(OWN, VALUE, VALUE + LONG_ROOM)
    first.view.setUint32(ROOM, LONG_ROOM, true)
    disturb()
    first.must("getsockopt", ...option, VALUE, ROOM)
    f.equal("the length of the value", first.view.getUint32(ROOM, true), TIMEVAL_BYTES)
    const value = first.bytes.subarray(VALUE, VALUE + LONG_ROOM)
    f.isTrue("the value", isSame(value.slice(0, TIMEVAL_BYTES), limit))
    f.isTrue("what is behind it", areOf(value.subarray(TIMEVAL_BYTES), OWN))
    const receiving = first.receive(one, 100)
    f.isTrue("it waits", isPending(receiving))
    disturb()
    await first.mustEnd("receive", receiving, EAGAIN)
    await second.mustEnd("send", second.send(other, counted(LITTLE)))
    await first.mustEnd("receive what is there", first.receive(one, 100))
    f.isTrue("the bytes", isSame(first.came, counted(LITTLE)))
    isOver()
  },
  async "a handler ends a call that waits, or lets it go on"(f) {
    for (const flags of [RAN, RAN_AND_RESTARTS]) {
      const both = two(f)
      const { lanes, first, second, one, other, disturb, isOver } = both
      const [here, there] = datagrams(both)
      const listener = first.listener(HERE, 1)
      let ran = 0
      first.behind.handle(
        Signal.HUP,
        () => {
          ran++
          disturb()
          first.must("getsockname", listener, ...first.room())
        },
        flags,
      )
      const calls: Readonly<Record<string, readonly [() => number | Promise<number>, () => void]>> =
        {
          accept: [() => first.accept(listener), () => void second.connect(second.socket(), HERE)],
          "a receive": [
            () => first.receive(one, 100),
            () => void second.send(other, counted(LITTLE)),
          ],
          "a receive of a datagram": [
            () => first.receiveAll(here, 100),
            () => void second.send(there, counted(LITTLE)),
          ],
        }
      for (const [name, [make, answer]] of Object.entries(calls)) {
        const what = flags === RAN ? name : `${name} with SA_RESTART`
        ran = 0
        const waiting = make()
        f.isTrue(`${what} waits`, isPending(waiting))
        await lanes.settle()
        void second.behind.kill(first.behind.pid, Signal.HUP)
        await lanes.settle()
        f.equal(`${what}: how often the handler ran`, ran, 1)
        if (flags !== RAN) answer()
        await first.mustEnd(what, waiting, flags === RAN ? EINTR : 0)
      }
      isOver()
    }
  },
  async "a poll waits for a file, for so long, or for a signal that its mask lets in"(f) {
    const { first, second, one, other, disturb, isOver } = two(f)
    const waiting = first.poll(toRead(one), inTime(Clock.MONOTONIC, 900))
    f.isTrue("it waits", isPending(waiting))
    disturb()
    await second.mustEnd("send", second.send(other, counted(LITTLE)))
    await first.mustEnd("poll", waiting)
    f.equal("what is ready", first.answers, "1 in")
    f.equal("a poll of what is ready", first.poll(toRead(one)), 0)
    f.equal("the same", first.answers, "1 in")
    await first.mustEnd("receive", first.receive(one, 100))
    const short = first.poll(toRead(one), inTime(Clock.MONOTONIC, LIMIT_MS))
    f.isTrue("a short one waits", isPending(short))
    disturb()
    await first.mustEnd("a short one", short)
    f.equal("what a short one says", first.answers, "2 time")

    let ran = 0
    first.behind.handle(Signal.HUP, () => void ran++)
    await first.behind.mask(MaskChange.Block, HUP_BIT)
    void second.behind.kill(first.behind.pid, Signal.HUP)
    const masked = first.poll(toRead(one), inTime(Clock.MONOTONIC, LIMIT_MS))
    await first.mustEnd("a signal that is blocked ends no poll", masked)
    f.equal("no handler ran", ran, 0)
    const open = first.pollOpen(toRead(one))
    await first.mustEnd("the mask of the call lets it in", open, -EINTR)
    f.equal("how often the handler ran", ran, 1)
    await first.behind.mask(MaskChange.Block, 0n, OUT)
    f.equal("the mask afterwards", first.view.getBigUint64(OUT, true), HUP_BIT)
    isOver()
  },
  // A program with an event loop asks without waiting. Whoever serves its lane tells it to ask again.
  async "a program hears later of what a poll without a wait asked for"(f) {
    const { lanes, first, second, one, other, isOver } = two(f)
    const { kernel } = lanes.h.world
    const { slot } = first.behind.seat.proc
    const now = inTime(Clock.MONOTONIC, 0)
    const polls: Readonly<Record<string, () => number | Promise<number>>> = {
      poll: () => first.poll(toRead(one), now),
      ppoll: () => first.pollOpen(toRead(one), now),
    }
    for (const [name, poll] of Object.entries(polls)) {
      kernel.soonest = 0
      f.equal(name, poll(), 0)
      f.equal(`${name}: nothing is ready yet`, first.answers, "2 time")
      f.equal(`${name}: nothing gets ready by itself`, kernel.soonest, Infinity)
      const before = kernel.proc(slot, P.Wake)
      await second.mustEnd("send", second.send(other, counted(LITTLE)))
      f.isTrue(`${name}: the program is woken`, kernel.proc(slot, P.Wake) !== before)
      await first.mustEnd("receive", first.receive(one, 100))
    }
    const timer = first.behind.now(PROC, "timerfd_create", Clock.MONOTONIC, 0)
    first.bytes.fill(0, VALUE, VALUE + TIMER_BYTES)
    first.view.setUint32(VALUE + TIMER_BYTES / 2 + 8, TIMER_MS * 1e6, true)
    const begun = performance.now()
    f.equal("timerfd_settime", first.behind.now(PROC, "timerfd_settime", timer, 0, VALUE, 0), 0)
    f.equal("a poll of a timer", first.poll(toRead(timer), now), 0)
    f.equal("its time is not over", first.answers, "2 time")
    const due = ofShared(kernel.soonest)
    const isRight = due > begun && due <= performance.now() + TIMER_MS
    f.isTrue(`it is due ${due - begun} ms after it was set`, isRight)
    isOver()
  },
  async "the settings of a terminal go there and come back"(f) {
    const { first, disturb, isOver } = two(f)
    const [master, slave] = first.terminal()
    const settings = raw(5, 0)
    const size = new Uint8Array(Uint16Array.of(WINDOW_ROWS, WINDOW_COLUMNS, 0, 0).buffer)
    const values = [
      ["the settings", Ioctl.TCSETS, Ioctl.TCGETS, settings],
      ["the size", Ioctl.TIOCSWINSZ, Ioctl.TIOCGWINSZ, size],
    ] as const
    for (const [what, sets, gets, value] of values) {
      disturb()
      f.equal(`${what} go there`, first.ioctl(slave, sets, value), 0)
      const area = first.bytes.subarray(VALUE, VALUE + 2 * LONG_ROOM)
      area.fill(OWN)
      disturb()
      f.equal(`${what} come back`, first.ioctl(slave, gets, VALUE), 0)
      f.isTrue(`${what} are the same`, isSame(area.slice(0, value.length), value))
      f.isTrue(`${what}: what is behind them`, areOf(area.subarray(value.length), OWN))
    }
    await first.mustEnd("type", first.behind.write(master, counted(LITTLE)))
    f.equal("ask how much there is", first.ioctl(slave, Ioctl.FIONREAD, VALUE), 0)
    f.equal("that much", first.view.getUint32(VALUE, true), LITTLE)
    isOver()
  },
  async "a file that is no terminal says so, and a socket how much has come"(f) {
    const { first, one, other, disturb, isOver } = two(f)
    await first.mustEnd("send", first.send(one, counted(LITTLE)))
    disturb()
    f.equal("ask how much there is", first.ioctl(other, Ioctl.FIONREAD, VALUE), 0)
    f.equal("that much", first.view.getUint32(VALUE, true), LITTLE)
    f.equal("ask for the settings", first.ioctl(other, Ioctl.TCGETS, VALUE), -Errno.NOTTY)
    f.equal("ask with no place", first.ioctl(other, Ioctl.FIONREAD, -4), -Errno.FAULT)
    isOver()
  },
  async "a program in the background changes the terminal when its handler says so"(f) {
    const lanes = new Lanes()
    const { by } = lanes.h.world
    by.expectSessionLeader(lanes.h.task)
    const shell = new Talker(f, lanes, lanes.program())
    const [, slave] = shell.terminal()
    const job = new Talker(f, lanes, lanes.child())
    const { pid } = job.behind
    by.setGroup(lanes.h.task, pid, pid)
    let ran = 0
    const settings = raw(7, 0)
    job.behind.handle(Signal.TTOU, () => void ran++)
    const cut = job.ioctl(slave, Ioctl.TCSETS, settings)
    await job.mustEnd("a handler ends the call", cut, -EINTR)
    f.equal("how often it ran", ran, 1)
    const front = (): void => {
      ran++
      f.equal("tcsetpgrp", shell.ioctl(slave, Ioctl.TIOCSPGRP, word(pid)), 0)
    }
    job.behind.handle(Signal.TTOU, front, RAN_AND_RESTARTS)
    await job.mustEnd("a handler lets it go on", job.ioctl(slave, Ioctl.TCSETS, settings))
    f.equal("how often that ran", ran, 2)
    f.equal("ask", job.ioctl(slave, Ioctl.TCGETS, VALUE), 0)
    const told = job.bytes.slice(VALUE, VALUE + settings.length)
    f.isTrue("the settings are there", isSame(told, settings))
    f.equal("calls in TypeScript", lanes.missed.join(), "")
    f.isWhole(lanes.h)
  },
}
await chooseCore(process.env.LAB_CORE, coreFile)
await runCases(cases as Readonly<Record<string, Case>>, () => false)
