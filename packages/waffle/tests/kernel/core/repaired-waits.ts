/** TypeScript checks O_NONBLOCK again after every wake. */
import { HostSignals } from "../host-signals.ts"
import { Clock, FdFlag, TIMER_ABSTIME, SignalMode } from "../../../kernel/abi/wire.ts"
import { MaskChange } from "../../../kernel/tables/process.ts"
import { PtyFlag } from "../../../kernel/tables/termios.ts"
import { Errno, P, Signal } from "../../../kernel/tables/layout.ts"
import { WORKER } from "../world.ts"
import { eventsOf } from "./eventful.ts"
import { setOf } from "./eventful-program.ts"
import { type Cases, type Findings, isInRust, onWaits } from "./findings.ts"
import { BUFFER } from "./program.ts"
import { childOf, secondThread } from "./relatives.ts"
import { onWaits as parks, Talker, two } from "./talker.ts"
import { Kind, newEnds, newHand } from "./two-ends.ts"
import { WatchProgram } from "./watching-program.ts"

const readers = {
  pipe: (p) => newEnds(p, Kind.PIPE)[0],
  socket: (p) => newEnds(p, Kind.SOCKET)[0],
  master: (p) => p.terminal(PtyFlag.NOCTTY)[0],
  eventfd: (p) => p.eventfd(0)!,
  timerfd: (p) => p.timerfd(Clock.MONOTONIC)!,
  signalfd: (p) => p.signalfd(-1, setOf(Signal.HUP))!,
  inotify: (p) => p.inotify()!,
} satisfies Record<string, (p: WatchProgram) => number>

const HANDLED = 1

function whileReading(f: Findings, open: (p: WatchProgram) => number): void {
  const h = newHand()
  const { kernel, by } = h.world
  eventsOf(h.world)
  const reader = new WatchProgram(h)
  const fd = open(reader)
  const other = childOf(h, h.task, WORKER)
  h.world.by.setSignal(h.task, Signal.INT, SignalMode.HANDLE)
  reader.place.seat.dispatch = () => (new HostSignals(kernel).claimSignal(h.task.slot) === Signal.INT ? HANDLED : 0)
  const waits = onWaits(
    reader,
    () => {
      f.equal("set the flag", by.setFlags(other, fd, FdFlag.NONBLOCK), 0)
      kernel.starve(false)
    },
    () => new HostSignals(kernel).kill(h.task.pid, Signal.INT),
  )
  reader.list([BUFFER, 256])
  f.equal("only the signal ends the read", reader.read(fd), Errno.INTR)
  f.equal("waits", waits(), 2)
  f.equal("the next read sees the flag", reader.read(fd), Errno.AGAIN)
  isInRust(f, h, "fd_read")
  f.isWhole(h)
}

const readCases: Cases = Object.fromEntries(
  Object.entries(readers).map(([name, open]) => [
    `a late O_NONBLOCK leaves a read waiting on ${name}`,
    (f: Findings) => whileReading(f, open),
  ]),
)

export const waitCases: Cases = {
  ...readCases,
  "a late flag never ends an eventfd read that another reader beat"(f) {
    const h = newHand()
    eventsOf(h.world)
    const reader = new WatchProgram(h)
    const other = new WatchProgram(h)
    const fd = reader.eventfd(0)!
    other.by = childOf(h, h.task, WORKER)
    const waits = onWaits(
      reader,
      () => {
        f.equal("set the flag", h.world.by.setFlags(other.by!, fd, FdFlag.NONBLOCK), 0)
        f.equal("first write", other.add(fd, 1n), 0)
        f.equal("first read", other.take(fd), 1n)
      },
      () => f.equal("second write", other.add(fd, 2n), 0),
    )
    f.equal("read", reader.take(fd), 2n)
    f.equal("waits", waits(), 2)
    f.equal("next read", reader.take(fd), Errno.AGAIN)
    f.isWhole(h)
  },
  "a late flag never ends a timerfd read that another reader beat"(f) {
    const h = newHand()
    eventsOf(h.world)
    const reader = new WatchProgram(h)
    const other = new WatchProgram(h)
    const fd = reader.timerfd(Clock.MONOTONIC)!
    other.by = childOf(h, h.task, WORKER)
    const expire = () =>
      f.equal("expire", other.setTime(fd, { first: 1n, period: 0n }, TIMER_ABSTIME), 0)
    const waits = onWaits(
      reader,
      () => {
        f.equal("set the flag", h.world.by.setFlags(other.by!, fd, FdFlag.NONBLOCK), 0)
        expire()
        f.equal("first tick", other.take(fd), 1n)
      },
      expire,
    )
    f.equal("second tick", reader.take(fd), 1n)
    f.equal("waits", waits(), 2)
    f.equal("next read", reader.take(fd), Errno.AGAIN)
    f.isWhole(h)
  },
  "a late flag never ends a signalfd read when another thread takes the signal"(f) {
    const h = newHand()
    eventsOf(h.world)
    const reader = new WatchProgram(h)
    const other = new WatchProgram(h)
    const { kernel, by } = h.world
    const fd = reader.signalfd(-1, setOf(Signal.HUP))!
    new HostSignals(kernel).changeMask(h.task.slot, MaskChange.Block, (1 << Signal.INT) | (1 << Signal.HUP))
    other.by = secondThread(h)
    const waits = onWaits(
      reader,
      () => {
        f.equal("set the flag", by.setFlags(other.by!, fd, FdFlag.NONBLOCK), 0)
        new HostSignals(kernel).kill(h.task.pid, Signal.INT)
        // Updating the mask wakes the file's list as well as the process.
        f.equal("change mask", other.signalfd(fd, setOf(Signal.INT)), fd)
        f.equal("first signal", other.takeSignals(fd), "2 0 0 0")
      },
      () => new HostSignals(kernel).kill(h.task.pid, Signal.INT),
    )
    f.equal("second signal", reader.takeSignals(fd), "2 0 0 0")
    f.equal("waits", waits(), 2)
    f.equal("next read", reader.takeSignals(fd), Errno.AGAIN)
    f.isWhole(h)
  },
  "a late flag never ends a socket read that another reader beat"(f) {
    const [h, reader, other] = two(f)
    const [one, there] = reader.pair()
    const waits = parks(
      reader,
      () => {
        f.equal("set the flag", h.world.by.setFlags(other.program.by!, one, FdFlag.NONBLOCK), 0)
        f.equal("first send", other.send(there, 1, 1), 0)
        other.receives(one, 1, 1)
      },
      () => f.equal("second send", other.send(there, 2, 1), 0),
    )
    reader.receives(one, 2, 1)
    f.equal("waits", waits(), 2)
    f.equal("next read", reader.receive(one), Errno.AGAIN)
    f.isWhole(h)
  },
  "a late flag leaves the same eventfd number waiting if another writer refills the counter"(f) {
    const h = newHand()
    eventsOf(h.world)
    const writer = new WatchProgram(h)
    const other = new WatchProgram(h)
    other.by = secondThread(h)
    const fd = writer.eventfd(1)!
    const full = 2n ** 64n - 2n
    const waits = onWaits(
      writer,
      () => {
        f.equal("set the flag", h.world.by.setFlags(other.by!, fd, FdFlag.NONBLOCK), 0)
        f.equal("first drain", other.take(fd), 1n)
        f.equal("refill", other.add(fd, 1n), 0)
      },
      () => f.equal("second drain", other.take(fd), 1n),
    )
    f.equal("write", writer.add(fd, full), 0)
    f.equal("waits", waits(), 2)
    f.equal("counter", other.take(fd), full)
    f.isWhole(h)
  },
  "a late O_NONBLOCK leaves a write waiting for room in an eventfd"(f) {
    const h = newHand()
    eventsOf(h.world)
    const writer = new WatchProgram(h)
    const reader = new WatchProgram(h)
    const fd = writer.eventfd(0)!
    const full = 2n ** 64n - 2n
    f.equal("fill", writer.add(fd, full), 0)
    const other = childOf(h, h.task, WORKER)
    reader.by = other
    const waits = onWaits(
      writer,
      () => {
        f.equal("set the flag", h.world.by.setFlags(other, fd, FdFlag.NONBLOCK), 0)
        h.world.kernel.starve(false)
      },
      () => f.equal("drain", reader.take(fd), full),
    )
    f.equal("write", writer.add(fd, 1n), 0)
    f.equal("waits", waits(), 2)
    f.equal("the new value", reader.take(fd), 1n)
    f.isWhole(h)
  },
  "a stop ends a wait, so the call sees a late O_NONBLOCK when it goes on"(f) {
    const [h, reader, other] = two(f)
    const { kernel, by } = h.world
    const [one] = reader.pair()
    const list = () => kernel.proc(h.task.slot, P.WaitList)
    const waits = parks(reader, () => {
      f.isTrue("the call notes its list", list() !== 0)
      f.equal("set the flag", by.setFlags(other.program.by!, one, FdFlag.NONBLOCK), 0)
      new HostSignals(kernel).kill(h.task.pid, Signal.STOP)
      f.equal("the list after the stop", list(), 0)
      new HostSignals(kernel).kill(h.task.pid, Signal.CONT)
    })
    f.equal("receive", reader.receive(one), Errno.AGAIN)
    f.equal("waits", waits(), 1)
    f.isWhole(h)
  },
  "a process that ends in a wait leaves no list in its row"(f) {
    const h = newHand()
    const reader = new Talker(f, h)
    const [one] = reader.pair()
    const child = childOf(h, h.task)
    const list = () => h.world.kernel.proc(child.slot, P.WaitList)
    reader.program.by = child
    parks(reader)
    try {
      reader.receive(one)
    } catch {
      // The test's own end of a wait that nobody ends.
    }
    f.isTrue("the call notes its list", list() !== 0)
    h.world.processes.end(child.slot, 0)
    f.equal("the list after the end", list(), 0)
  },
}
