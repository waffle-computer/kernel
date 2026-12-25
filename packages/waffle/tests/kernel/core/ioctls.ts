/**
 * What `ioctl` says of everything that is no terminal: how many bytes can be read there, and what other questions get. The answers
 * are those of Linux 7.2. In a process of its own:
 * `LAB_CORE=rust bun packages/waffle/tests/kernel/core/ioctls.ts [CASE...]`.
 */
import { Hand } from "../../../../../lab/combined/core/cases.ts"
import { Open, RIGHT_READ, RIGHT_WRITE, Signal, Whence } from "../../../kernel/abi/wire.ts"
import { Device } from "../../../kernel/core-ts/combined/devices.ts"
import { Domain, Shut, SocketType } from "../../../kernel/core-ts/terminals/kernel/sockets.ts"
import { Ioctl } from "../../../kernel/core-ts/terminals/kernel/termios.ts"
import {
  ALL_CHANGES,
  Bit,
  Event,
  EVENT_BYTES,
  NAME_UNIT,
} from "../../../kernel/core-ts/terminals/kernel/watches.ts"
import { Errno } from "../core.ts"
import { stopClock } from "../world.ts"
import { FIFO, makeFifo } from "./added.ts"
import { coreNamed } from "./builds.ts"
import { eventsOf } from "./eventful.ts"
import { setOf } from "./eventful-program.ts"
import { coreFile } from "./files.ts"
import { type Cases, type Findings, isInRust, runCases } from "./findings.ts"
import { BUFFER, OUT } from "./program.ts"
import { inet, putAddress, RESULT, type SocketName, unix } from "./socket-steps.ts"
import { chooseCore } from "./version.ts"
import { WatchProgram } from "./watching-program.ts"
import "./sockets.ts"
import "./with-terminals.ts"

/** No program here has that much memory. */
const OUTSIDE = 0xffff_fff0 | 0
const UNTOUCHED = -77
const MONOTONIC = 1
const LONG = 65536
/** How often a file is opened and closed. Each time leaves two records. */
const [FEW_NEWS, MANY_NEWS] = [1500, 9000] as const
const FILE = "/open/file"
const HERE = inet(5000)
const THERE = unix("\0there")
/** Questions about terminals, and one that nobody knows. */
const OTHERS = [
  Ioctl.TCGETS,
  Ioctl.TCSETS,
  Ioctl.TIOCGWINSZ,
  Ioctl.TIOCSWINSZ,
  Ioctl.TIOCGPGRP,
  Ioctl.TIOCNOTTY,
  0x1234 as Ioctl,
] as const
const NO_TERMINAL = "NOTTY to all"
const UNKNOWN = "INVAL to all"
const errnoOf = (answer: number | undefined): string => Errno[0 - (answer ?? 0)] ?? String(answer)

class Asking extends WatchProgram {
  constructor(readonly f: Findings) {
    super(new Hand(false))
    eventsOf(this.h.world)
    this.h.addProc()
  }
  /** Descriptors come back as they are, and everything else is an error of the test. */
  must(what: string, answer: number | undefined): number {
    this.f.isTrue(`${what}: ${answer}`, answer !== undefined && answer >= 0)
    return answer ?? UNTOUCHED
  }
  done(what: string, answer: number | undefined): void {
    this.f.equal(what, answer, 0)
  }
  file(path: string, rights = RIGHT_READ, flags = 0): number {
    this.done(`open ${path}`, this.open(path, rights, 0, flags))
    return this.opened!
  }
  goTo(fd: number, place: number): void {
    this.done(`seek to ${place}`, this.seek(fd, place, Whence.SET))
  }
  sends(name: SocketName, ...args: readonly number[]): void {
    this.done(name, this.net(name, ...args))
  }
  get told(): string {
    return String(this.view.getInt32(OUT, true))
  }
  socket(domain: Domain, type: SocketType): number {
    this.sends("socket", domain, type, 0, RESULT)
    return this.view.getUint32(RESULT, true)
  }
  pair(type: SocketType): readonly [number, number] {
    this.sends("socketpair", Domain.UNIX, type, 0, RESULT)
    return [this.view.getUint32(RESULT, true), this.view.getUint32(RESULT + 4, true)]
  }
  bound(type: SocketType, address: Uint8Array): number {
    const fd = this.socket(address[0]!, type)
    this.sends("bind", fd, ...putAddress(this.place.memory!, address))
    return fd
  }
  /** Sends so many bytes. */
  say(fd: number, bytes: number): void {
    this.sends("send", fd, BUFFER, bytes, 0, RESULT)
  }
  /**
   * What `FIONREAD` says, with a place for the answer and with none, and what the others hear. In short when that is the same
   * for all of them.
   */
  ask(fd: number): string {
    this.view.setInt32(OUT, UNTOUCHED, true)
    const answer = this.ioctl(fd, Ioctl.FIONREAD)
    const unread = answer === 0 ? this.told : errnoOf(answer)
    const nowhere = errnoOf(this.ioctl(fd, Ioctl.FIONREAD, OUTSIDE))
    const others = new Set(OTHERS.map((request) => errnoOf(this.ioctl(fd, request))))
    const other = Array.from(others).join("+")
    if (unread === nowhere && nowhere === other) return `${unread} to all`
    return `${unread}, ${nowhere}, ${other}`
  }
  /** So many bytes can be read there, and it is no terminal. */
  has(what: string, fd: number, bytes: number): void {
    this.f.equal(what, this.ask(fd), `${bytes}, FAULT, NOTTY`)
  }
  says(what: string, fd: number, want: string): void {
    this.f.equal(what, this.ask(fd), want)
  }
  /** Reads until so many bytes have come, and answers how many that were. */
  readAll(fd: number, bytes: number): number {
    let sum = 0
    this.list([BUFFER, LONG])
    while (sum < bytes) {
      this.done("read", this.read(fd))
      sum += this.moved ?? bytes
    }
    return sum
  }
  /** What the last record of the last read is about. */
  get saysLost(): boolean {
    const last = BUFFER + this.moved! - EVENT_BYTES
    return this.view.getInt32(last + Event.Mask * 4, true) === Bit.OVERFLOW
  }
  over(): void {
    isInRust(this.f, this.h, "tty_ioctl")
    this.f.isWhole(this.h)
  }
}

const cases: Cases = {
  "a file tells how far its end is"(f) {
    const asks = new Asking(f)
    const fd = asks.file(FILE, RIGHT_READ | RIGHT_WRITE, Open.CREAT)
    asks.done("write", asks.writeText(fd, "hello world"))
    asks.has("at the end", fd, 0)
    asks.goTo(fd, 4)
    asks.has("in the middle", fd, 7)
    asks.goTo(fd, 20)
    asks.has("behind the end", fd, -9)
    asks.has("open for writing alone", asks.file(FILE, RIGHT_WRITE), 11)
    asks.goTo(fd, 0)
    asks.done("make it longer", asks.resize(fd, 3_000_000_000))
    asks.has("more than the answer has room for", fd, 3_000_000_000 | 0)
    asks.over()
  },
  "a file of /proc has its end at 0"(f) {
    const asks = new Asking(f)
    const fd = asks.file("/proc/self/stat")
    asks.has("at the start", fd, 0)
    f.equal("read", asks.readText(fd, 10).length, 10)
    asks.has("after ten bytes", fd, -10)
    asks.says("a folder there", asks.file("/proc/self"), NO_TERMINAL)
    asks.over()
  },
  "a folder, a device and a name only"(f) {
    const asks = new Asking(f)
    const { files } = asks.h.world
    asks.says("a folder", asks.file("/open"), NO_TERMINAL)
    asks.says("/dev/null", asks.file("/dev/null"), NO_TERMINAL)
    for (const [path, device] of [
      ["/dev/random", Device.RANDOM],
      ["/dev/urandom", Device.URANDOM],
    ] as const) {
      files.device(path, device)
      asks.says(path, asks.file(path), UNKNOWN)
    }
    asks.file(FILE, RIGHT_READ | RIGHT_WRITE, Open.CREAT)
    asks.says("a file by its name", asks.file(FILE, RIGHT_READ, Open.PATH), "BADF to all")
    asks.says("a folder by its name", asks.file("/open", RIGHT_READ, Open.PATH), "BADF to all")
    asks.over()
  },
  "pipes, and those with a name"(f) {
    const asks = new Asking(f)
    asks.done("pipe", asks.pipe())
    const [from, to] = [asks.view.getUint32(OUT, true), asks.view.getUint32(OUT + 4, true)]
    asks.has("an empty pipe", from, 0)
    asks.done("write", asks.writeText(to, "abc"))
    asks.has("where it is read", from, 3)
    asks.has("where it is written", to, 3)
    makeFifo(asks.h.world)
    const fifo = asks.file(FIFO, RIGHT_READ | RIGHT_WRITE)
    asks.done("write", asks.writeText(fifo, "abcd"))
    asks.has("one with a name", fifo, 4)
    asks.over()
  },
  "what brings no bytes as they are"(f) {
    const asks = new Asking(f)
    const { pid } = asks.h.task
    asks.says("eventfd", asks.must("eventfd", asks.eventfd(3)), NO_TERMINAL)
    asks.says("timerfd", asks.must("timerfd", asks.timerfd(MONOTONIC)), NO_TERMINAL)
    const signals = asks.signalfd(-1, setOf(Signal.INT))
    asks.says("signalfd", asks.must("signalfd", signals), NO_TERMINAL)
    asks.says("pidfd", asks.must("pidfd", asks.pidfd(pid)), NO_TERMINAL)
    asks.says("epoll", asks.must("epoll", asks.epoll()), UNKNOWN)
    asks.over()
  },
  "inotify tells how long all of its records are"(f) {
    const asks = new Asking(f)
    const fd = asks.must("inotify", asks.inotify())
    asks.must("watch", asks.observe(fd, "/open", ALL_CHANGES))
    asks.has("nothing has come", fd, 0)
    asks.done("mkdir", asks.mkdir("/open/folder"))
    asks.has("a folder is made", fd, EVENT_BYTES + NAME_UNIT)
    // They are in several blocks then, and at last more are lost than there is room for.
    let saysLost = false
    for (const times of [FEW_NEWS, MANY_NEWS]) {
      for (let count = 0; count < times; count++)
        asks.done("close", asks.close(asks.file("/open/folder")))
      const unread = Number.parseInt(asks.ask(fd))
      f.equal(`how much there is to read after ${times}`, asks.readAll(fd, unread), unread)
      saysLost = asks.saysLost
      asks.has("all is read", fd, 0)
    }
    f.isTrue("no record says that some are lost", saysLost)
    asks.over()
  },
  "a stream tells how many bytes wait"(f) {
    const asks = new Asking(f)
    const [here, there] = asks.pair(SocketType.STREAM)
    asks.has("nothing has come", here, 0)
    asks.say(there, 5)
    asks.has("five bytes", here, 5)
    asks.sends("shutdown", here, Shut.READ)
    asks.has("after shutdown", here, 5)
    asks.done("close the other side", asks.close(there))
    asks.has("nobody is there any more", here, 5)
    asks.over()
  },
  "a socket that listens has no bytes"(f) {
    const asks = new Asking(f)
    for (const address of [HERE, THERE]) {
      asks.has("a new one", asks.socket(address[0]!, SocketType.STREAM), 0)
      const fd = asks.bound(SocketType.STREAM, address)
      asks.has("with a name", fd, 0)
      asks.sends("listen", fd, 1)
      asks.says("it listens", fd, "INVAL, INVAL, NOTTY")
      const client = asks.socket(address[0]!, SocketType.STREAM)
      asks.sends("connect", client, ...putAddress(asks.place.memory!, address))
      asks.says("somebody waits there", fd, "INVAL, INVAL, NOTTY")
      asks.has("the other side", client, 0)
    }
    asks.over()
  },
  "datagrams tell how long the first one is"(f) {
    const asks = new Asking(f)
    const to = asks.bound(SocketType.DGRAM, HERE)
    const from = asks.socket(Domain.INET4, SocketType.DGRAM)
    asks.has("nothing has come", to, 0)
    asks.sends("connect", from, ...putAddress(asks.place.memory!, HERE))
    asks.say(from, 3)
    asks.say(from, 6)
    asks.say(from, 0)
    for (const [index, bytes] of [3, 6, 0].entries()) {
      asks.has(`datagram ${index}`, to, bytes)
      asks.sends("recv", to, BUFFER, LONG, 0, RESULT)
    }
    asks.has("all have been read", to, 0)
    asks.over()
  },
}

stopClock()
await chooseCore(coreNamed(process.env.LAB_CORE), coreFile)
await runCases(cases, () => false)
