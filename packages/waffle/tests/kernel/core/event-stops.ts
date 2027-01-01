/** The calls of `eventfd`, `timerfd`, `signalfd` and `epoll` for `stopped.ts`, which ends the Worker at each of their steps. */
import { setProcessWord } from "../processes.ts"
import { TypeFlag } from "../../../kernel/abi/socket-wire.ts"
import { Clock, FdFlag, WaitId, WaitOption } from "../../../kernel/abi/wire.ts"
import { BLOCK_BYTES, P, Signal } from "../../../kernel/tables/layout.ts"
import { MaskChange, Ready } from "../../../kernel/tables/process.ts"
import { DupFlag } from "../../../kernel/abi/file-calls.ts"
import { Flag, TimerFlag, Ctl } from "../../../kernel/tables/events.ts"
import type { Hand } from "../../../../../lab/combined/core/cases.ts"
import type { Stop } from "../../../../../lab/combined/core/stops.ts"
import { Domain, SocketType } from "../../../kernel/tables/sockets.ts"
import { FIFO, makeFifo } from "./added.ts"
import { comesDue, EDGE, EventProgram, inMs, ONCE, setOf } from "./eventful-program.ts"
import { toRead } from "./polling.ts"
import { BUFFER } from "./program.ts"
import { locksAll, net, netWith, openAs, Rights, socketPair } from "./programs.ts"
import { childOf, thread } from "./relatives.ts"
import { inet, RESULT } from "./socket-steps.ts"

/** Long over on the clock of the timers, and so far away that no test gets there. */
const [PAST_MS, LONG_MS] = [1, 1e9]
/** Its time has come once, and does not come again during a test. */
const DUE = inMs(PAST_MS, 4e12)
/** The descriptors of the cases, which open their files in this order. */
const [FIRST, SECOND, THIRD, FOURTH, FIFTH] = [0, 1, 2, 3, 4] as const
/** The one that `watchAll` leaves. */
const ALL = 6

const HERE = inet(5000)
function newSocket(h: Hand, ways = 0): void {
  works(-net(h, "socket", Domain.INET4, SocketType.STREAM | ways, 0, RESULT))
}
/** Descriptor 0 takes connections. */
function listens(h: Hand): void {
  newSocket(h)
  works(-netWith(h, "bind", FIRST, HERE), -net(h, "listen", FIRST, 1))
}

/** A program of the calling process, or of a child of it. */
function programOf(h: Hand, isOther = false): EventProgram {
  const program = new EventProgram(h)
  if (isOther) program.by = childOf(h, h.task)
  return program
}
export function sleeps(answer: string | number | bigint | undefined): void {
  if (answer !== undefined) throw new Error(`it didn't have to wait: ${answer}`)
}
export function works(...answers: readonly (number | undefined)[]): void {
  for (const answer of answers)
    if (answer === undefined || answer < 0) throw new Error(`it failed: ${answer}`)
}
function move(program: EventProgram, how: "read" | "write", fd: number, bytes: number): void {
  program.list([BUFFER, bytes])
  works(-program[how](fd)!)
}
function setDue(program: EventProgram, timer: number): void {
  works(program.setTime(timer, DUE, TimerFlag.ABSTIME))
}
/** Each kind of file that an `epoll` can watch, and one that watches them all. Only the `eventfd` has something, its `count`. */
export function watchAll(h: Hand, count: number): EventProgram {
  const program = programOf(h)
  works(program.pipe())
  const files = [
    program.eventfd(count)!,
    program.timerfd(Clock.MONOTONIC)!,
    program.signalfd(-1, setOf(Signal.INT))!,
    program.epoll()!,
  ]
  works(...files)
  works(program.epoll())
  for (const fd of [FIRST, ...files]) works(program.watch(ALL, fd))
  return program
}
/** Two descriptors stand for a child, and an `epoll` hears of each change of one. Somebody waits for either. This is its row. */
export function followed(h: Hand): number {
  const child = childOf(h, h.task)
  const program = programOf(h)
  works(program.pidfd(child.pid), program.pidfd(child.pid), program.epoll())
  works(program.watch(THIRD, SECOND, Ready.In | EDGE))
  sleeps(programOf(h, true).poll(toRead(FIRST)))
  sleeps(programOf(h, true).wait(THIRD, -1))
  return child.slot
}
function holdBack(h: Hand, signal: Signal): void {
  h.world.signals.changeMask(h.task.slot, MaskChange.Block, 1 << signal)
  h.world.signals.kill(h.task.pid, signal)
}

/** The last file is an epoll with a pipe and two numbers. The pipe had room, and the first number was there. The second is `last`. */
function tookSome(h: Hand, last: number): void {
  const program = programOf(h)
  works(program.pipe(), program.eventfd(1), program.eventfd(1), program.epoll())
  works(program.watch(FIFTH, SECOND, Ready.Out))
  for (const fd of [THIRD, FOURTH]) works(program.watch(FIFTH, fd))
  move(program, "write", SECOND, BLOCK_BYTES)
  works(Number(program.take(THIRD)))
  if (last === 0) works(Number(program.take(FOURTH)))
}

export const eventStops: Readonly<Record<string, Stop>> = {
  // New files

  "make an eventfd": {
    prepare: (h) => void h.open("/etc"),
    call: (h) => works(programOf(h).eventfd(3, Flag.SEMAPHORE | Flag.CLOEXEC)),
  },
  "make a timer": { call: (h) => works(programOf(h).timerfd(Clock.REALTIME, Flag.NONBLOCK)) },
  "make a signalfd": { call: (h) => works(programOf(h).signalfd(-1, setOf(Signal.INT))) },
  "make an epoll": { call: (h) => works(programOf(h).epoll(Flag.CLOEXEC)) },
  // The new object is given back.
  "make an eventfd without a descriptor": {
    prepare: (h) => setProcessWord(h.world.kernel, h.task.slot, P.FileLimit, 0),
    call: (h) => programOf(h).eventfd(3),
  },

  // Numbers

  "read an eventfd that others wait to write": {
    prepare: (h) => {
      const program = programOf(h)
      works(program.eventfd(1), program.epoll(), program.watch(SECOND, FIRST, Ready.Out | EDGE))
      works(program.add(FIRST, 2n ** 64n - 3n))
      const other = programOf(h, true)
      sleeps(other.add(FIRST, 5n))
    },
    call: (h) => programOf(h).take(FIRST),
    wakes: true,
  },
  "write an eventfd that others wait to read": {
    prepare: (h) => {
      const program = programOf(h)
      works(program.eventfd(0), program.epoll(), program.watch(SECOND, FIRST))
      sleeps(programOf(h, true).take(FIRST))
      sleeps(programOf(h, true).wait(SECOND, -1))
    },
    call: (h) => works(programOf(h).add(FIRST, 2n ** 32n + 1n)),
    wakes: true,
  },
  "read an eventfd in a thread that has to wait": {
    prepare: (h) => {
      works(programOf(h).eventfd(0))
      thread(h, h.task, true)
      h.task.threaded = true
    },
    call: (h) => sleeps(programOf(h).take(FIRST)),
  },
  "write an eventfd that is full": {
    prepare: (h) => {
      const program = programOf(h)
      works(program.eventfd(0), program.add(FIRST, 2n ** 64n - 2n))
    },
    call: (h) => sleeps(programOf(h).add(FIRST, 1n)),
  },

  // Timers

  "set a timer that somebody waits for": {
    prepare: (h) => {
      const program = programOf(h)
      works(program.timerfd(Clock.MONOTONIC), program.setTime(FIRST, inMs(LONG_MS, 4e12)))
      works(program.epoll(), program.watch(SECOND, FIRST))
      sleeps(programOf(h, true).take(FIRST))
      sleeps(programOf(h, true).wait(SECOND, -1))
      comesDue(h, FIRST)
    },
    call: (h) => works(programOf(h).setTime(FIRST, inMs(LONG_MS, 7), TimerFlag.ABSTIME, false)),
    wakes: true,
  },
  "look at a timer that is due": {
    prepare: (h) => {
      const program = programOf(h)
      works(program.timerfd(Clock.MONOTONIC), program.epoll(), program.watch(SECOND, FIRST))
      sleeps(programOf(h, true).take(FIRST))
      setDue(program, FIRST)
    },
    call: (h) => works(programOf(h).look(FIRST)),
    wakes: true,
  },

  // Signals

  "let a signalfd read other signals": {
    prepare: (h) => {
      const program = programOf(h)
      works(program.signalfd(-1, setOf(Signal.INT)))
      sleeps(programOf(h, true).takeSignals(FIRST))
    },
    call: (h) => works(programOf(h).signalfd(FIRST, setOf(Signal.HUP, Signal.CHLD))),
    wakes: true,
  },
  "read a signalfd": {
    prepare: (h) => {
      works(programOf(h).signalfd(-1, setOf(Signal.INT, Signal.HUP)))
      holdBack(h, Signal.INT)
      holdBack(h, Signal.HUP)
    },
    call: (h) => programOf(h).takeSignals(FIRST),
  },

  // What an `epoll` watches

  "watch a pipe that has something": {
    prepare: (h) => {
      const program = programOf(h)
      works(program.pipe(), program.epoll(), program.epoll(), program.watch(FOURTH, THIRD))
      move(program, "write", SECOND, 100)
      sleeps(programOf(h, true).wait(FOURTH, -1))
    },
    call: (h) => works(programOf(h).watch(THIRD, FIRST)),
    wakes: true,
  },
  "watch a timer that comes due later, while somebody waits": {
    prepare: (h) => {
      const program = programOf(h)
      works(program.timerfd(Clock.MONOTONIC), program.setTime(FIRST, inMs(LONG_MS)))
      works(program.epoll())
      sleeps(programOf(h, true).wait(SECOND, -1))
    },
    call: (h) => works(programOf(h).watch(SECOND, FIRST)),
    wakes: true,
  },
  "watch a full pipe, a timer and an epoll": {
    prepare: (h) => {
      const program = programOf(h)
      works(program.pipe(), program.timerfd(Clock.MONOTONIC), program.epoll(), program.epoll())
      move(program, "write", SECOND, BLOCK_BYTES)
      setDue(program, THIRD)
    },
    call: (h) => {
      const program = programOf(h)
      for (const fd of [SECOND, THIRD, FOURTH])
        works(program.watch(FIFTH, fd, Ready.Out | Ready.In))
    },
    several: true,
  },
  "watch a FIFO that is open for both ends": {
    prepare: (h) => {
      makeFifo(h.world)
      works(openAs(h, FIFO, Rights.BOTH), programOf(h).epoll())
      move(programOf(h), "write", FIRST, 100)
    },
    call: (h) => works(programOf(h).watch(SECOND, FIRST, Ready.In | Ready.Out)),
  },
  "close the last reader of a FIFO, whose writer is watched": {
    prepare: (h) => {
      makeFifo(h.world)
      for (const rights of [Rights.READ, Rights.WRITE])
        works(openAs(h, FIFO, rights, FdFlag.NONBLOCK))
      // An error is told to whoever asks for nothing too.
      works(programOf(h).epoll(), programOf(h).watch(THIRD, SECOND, 0))
    },
    call: (h) => works(programOf(h).close(FIRST)),
    several: true,
  },
  "close a FIFO that is watched from both ends": {
    prepare: (h) => {
      makeFifo(h.world)
      works(openAs(h, FIFO, Rights.BOTH), programOf(h).epoll())
      works(programOf(h).watch(SECOND, FIRST, Ready.In | Ready.Out))
    },
    call: (h) => works(programOf(h).close(FIRST)),
    several: true,
  },
  "watch a timer that is due in another way": {
    prepare: (h) => {
      const program = programOf(h)
      works(program.eventfd(1), program.timerfd(Clock.MONOTONIC), program.epoll())
      works(program.watch(THIRD, FIRST), program.watch(THIRD, SECOND))
      setDue(program, SECOND)
    },
    call: (h) => works(programOf(h).control(THIRD, Ctl.MOD, SECOND, Ready.In | EDGE, 77n)),
    wakes: true,
  },
  "change the middle ready watch on three descriptors of one pipe": {
    prepare: (h) => {
      const program = programOf(h)
      works(program.pipe(), program.epoll())
      works(program.dup(FIRST, FOURTH, DupFlag.EXACT), program.dup(FIRST, FIFTH, DupFlag.EXACT))
      for (const fd of [FIRST, FOURTH, FIFTH]) works(program.watch(THIRD, fd))
      move(program, "write", SECOND, 1)
      if (program.moved !== 1) throw new Error("the watched pipe did not receive a byte")
    },
    call: (h) => works(programOf(h).control(THIRD, Ctl.MOD, FOURTH, Ready.In | EDGE, 0n)),
  },
  "watch one of three no more": {
    prepare: (h) => {
      const program = programOf(h)
      works(program.eventfd(1), program.eventfd(1), program.eventfd(1), program.epoll())
      for (const fd of [FIRST, SECOND, THIRD]) works(program.watch(FOURTH, fd))
    },
    call: (h) => works(programOf(h).control(FOURTH, Ctl.DEL, SECOND)),
  },

  // What it tells

  "epoll tells of all kinds of files": {
    prepare: (h) => {
      const program = watchAll(h, 1)
      works(program.watch(ALL, SECOND, Ready.Out))
      move(program, "write", SECOND, 100)
      setDue(program, FOURTH)
      holdBack(h, Signal.INT)
    },
    call: (h) => works(programOf(h).wait(ALL, 0)),
    // First it looks at the files that nobody watches for it.
    several: true,
  },
  "epoll tells of changes": {
    prepare: (h) => {
      const program = programOf(h)
      works(program.pipe(), program.epoll(), program.watch(THIRD, FIRST, Ready.In | EDGE))
      works(program.watch(THIRD, SECOND, Ready.Out | EDGE))
      move(program, "write", SECOND, 100)
    },
    call: (h) => works(programOf(h).wait(THIRD, 0)),
  },
  "epoll tells once": {
    prepare: (h) => {
      const program = programOf(h)
      works(program.eventfd(1), program.eventfd(1), program.epoll())
      for (const fd of [FIRST, SECOND]) works(program.watch(THIRD, fd, Ready.In | ONCE))
    },
    call: (h) => works(programOf(h).wait(THIRD, 0)),
  },
  "epoll finds that it is over": {
    prepare: (h) => {
      const program = programOf(h)
      works(program.pipe(), program.epoll(), program.watch(THIRD, SECOND, Ready.Out))
      move(program, "write", SECOND, BLOCK_BYTES)
    },
    call: (h) => works(programOf(h).wait(THIRD, 0)),
  },
  "poll an epoll in which only the last has news left": {
    prepare: (h) => tookSome(h, 1),
    call: (h) => works(programOf(h).poll(toRead(FIFTH))),
  },
  // Rust looks once before it waits, and both looks are changes of their own.
  "poll an epoll whose news are gone": {
    prepare: (h) => tookSome(h, 0),
    call: (h) => sleeps(programOf(h).poll(toRead(FIFTH))),
    several: true,
  },
  // The first of them has a watch for it, and nothing that the timer says is for that one.
  "poll two epolls when a timer comes due": {
    prepare: (h) => {
      const program = programOf(h)
      works(program.timerfd(Clock.MONOTONIC), program.eventfd(0), program.epoll(), program.epoll())
      works(program.watch(THIRD, FIRST, Ready.Out), program.watch(THIRD, SECOND))
      works(program.watch(FOURTH, FIRST), program.setTime(FIRST, inMs(LONG_MS)))
      works(program.add(SECOND, 1n), Number(program.take(SECOND)))
      comesDue(h, FIRST)
    },
    call: (h) => works(programOf(h).poll(toRead(THIRD), toRead(FOURTH))),
  },
  "epoll that has to wait": {
    prepare: (h) => {
      watchAll(h, 0)
      thread(h, h.task, true)
      h.task.threaded = true
    },
    call: (h) => sleeps(programOf(h).wait(ALL, -1)),
  },

  // Processes

  "make a descriptor of a process": { call: (h) => works(programOf(h).pidfd(h.task.pid)) },
  "close one of two descriptors of a process": {
    prepare: (h) => works(programOf(h).pidfd(h.task.pid), programOf(h).pidfd(h.task.pid)),
    call: (h) => works(programOf(h).close(FIRST)),
    several: true,
  },
  "collect a child that descriptors stand for": {
    prepare: (h) => {
      h.world.processes.end(followed(h), 0)
      const program = programOf(h)
      works(program.wait(THIRD, 0))
      sleeps(programOf(h, true).wait(THIRD, -1))
    },
    call: (h) => works(programOf(h).waitid(WaitId.ALL, 0, WaitOption.EXITED)),
    wakes: true,
  },

  // The watches of a socket

  "connect a socket that two epolls watch": {
    prepare: (h) => {
      const program = programOf(h)
      listens(h)
      newSocket(h)
      works(program.epoll(), program.epoll())
      works(program.watch(THIRD, SECOND, Ready.Out | EDGE))
      works(program.wait(THIRD, 0))
      works(program.watch(FOURTH, SECOND, Ready.In | EDGE))
      works(program.wait(FOURTH, 0))
      sleeps(programOf(h, true).wait(THIRD, -1))
    },
    call: (h) => works(-netWith(h, "connect", SECOND, HERE)),
    wakes: true,
  },
  "hear that nobody took a connection, with a watch": {
    prepare: (h) => {
      const program = programOf(h)
      newSocket(h, TypeFlag.NONBLOCK)
      netWith(h, "connect", FIRST, HERE)
      works(
        program.epoll(),
        program.watch(SECOND, FIRST, Ready.Out | EDGE),
        program.wait(SECOND, 0),
      )
      sleeps(programOf(h, true).wait(SECOND, -1))
    },
    call: (h) => netWith(h, "connect", FIRST, HERE),
    wakes: true,
  },
  "close a socket that is watched, while somebody has a lock on a file": {
    prepare: (h) => {
      const program = programOf(h)
      socketPair(h)
      works(program.epoll(), program.watch(THIRD, FIRST), program.watch(THIRD, SECOND, Ready.Out))
      locksAll(h, h.open("/open/a", { write: true }))
    },
    call: (h) => works(programOf(h).close(FIRST)),
    wakes: true,
    several: true,
  },

  // The end of a file

  "close an eventfd that two epolls watch": {
    prepare: (h) => {
      const program = programOf(h)
      works(program.eventfd(1), program.epoll(), program.epoll())
      for (const epoll of [SECOND, THIRD]) works(program.watch(epoll, FIRST))
    },
    call: (h) => works(programOf(h).close(FIRST)),
    several: true,
  },
  "dup onto the last of an eventfd that two epolls watch": {
    prepare: (h) => {
      const program = programOf(h)
      works(program.eventfd(1), program.epoll(), program.epoll(), program.eventfd(0))
      for (const epoll of [SECOND, THIRD]) works(program.watch(epoll, FIRST))
    },
    call: (h) => works(programOf(h).dup(FOURTH, FIRST, DupFlag.EXACT)),
    several: true,
  },
  "close an epoll that watches all kinds of files": {
    prepare: (h) => void watchAll(h, 1),
    call: (h) => works(programOf(h).close(ALL)),
    several: true,
  },
}
