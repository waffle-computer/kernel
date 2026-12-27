/** What `costs.ts` times of the calls that wait for several files at once. */
import { Sub } from "../../../kernel/abi/poll-wire.ts"
import { Clock } from "../../../kernel/abi/wire.ts"
import { Ready } from "../../../kernel/core-ts/combined/kernel/kernel.ts"
import { EVENT_BYTES, TimerFlag } from "../../../kernel/core-ts/terminals/event-calls.ts"
import { Ctl, EpollBit } from "../../../kernel/core-ts/terminals/kernel/epoll.ts"
import type { Argument, Made, Turns } from "./caller.ts"
import { type Asked, inTime, putQuestions, toRead } from "./polling.ts"

const [WASI, PROC] = ["wasi_snapshot_preview1", "runtime_proc"] as const
export const EVENT_CALLS = [
  [WASI, "poll_oneoff"],
  [PROC, "eventfd"],
  [PROC, "timerfd_create"],
  [PROC, "timerfd_settime"],
  [PROC, "epoll_create1"],
  [PROC, "epoll_ctl"],
  [PROC, "epoll_pwait"],
] as const
type EventCall = (typeof EVENT_CALLS)[number][1] | "fd_read" | "fd_write"
/** The program that makes them. It is a process of its own, because a `fork` copies all that a process has open. */
interface Program {
  readonly memory: WebAssembly.Memory
  room(bytes: number): number
  /** Where a list with one piece of so many bytes is. */
  piece(bytes: number): number
  call(name: EventCall, ...args: readonly Argument[]): Made
  once(...calls: readonly Made[]): void
  word(at: number): number
}
/** The end of an empty pipe that somebody writes a byte into when the program waits, and the call that reads it. */
interface Woken {
  readonly fd: number
  readonly read: Made
}

const FILES = 8
const MOST_EVENTS = 64
/** How a timer is set: its period and its first time, each in seconds and nanoseconds. */
const TIME_WORDS = 4
const FOR_EVER = -1n

export function eventCosts(program: Program, woken: Woken): Readonly<Record<string, Turns>> {
  const answers = program.room(MOST_EVENTS * Sub.EVENT_BYTES)
  const out = program.room(4)
  const view = new DataView(program.memory.buffer)
  /** A call that makes a descriptor. */
  const made = (
    name: "eventfd" | "epoll_create1" | "timerfd_create",
    ...args: readonly number[]
  ): number => {
    program.once({ ...program.call(name, ...args), into: out })
    return program.word(out)
  }
  /** The call, which has to find so many things ready. */
  const finds = (count: number, call: Made): Made => {
    program.once(call)
    if (program.word(out) !== count) throw new Error(`${program.word(out)} are ready, not ${count}`)
    return call
  }
  const poll = (...asked: readonly Asked[]): Made => {
    const at = program.room(asked.length * Sub.BYTES)
    putQuestions(view, at, asked)
    return program.call("poll_oneoff", at, answers, asked.length, out)
  }
  const wait = (epoll: number, ns: bigint): Made =>
    program.call("epoll_pwait", epoll, answers, MOST_EVENTS, ns, 0, out)
  const watch = (epoll: number, fd: number, bits = 0): Made => {
    const event = program.room(EVENT_BYTES)
    view.setUint32(event, Ready.In | bits, true)
    return program.call("epoll_ctl", epoll, Ctl.ADD, fd, event)
  }

  /** Adds 1 to an `eventfd`, and takes that out again. */
  const one = program.piece(8)
  view.setBigUint64(view.getUint32(one, true), 1n, true)
  const count = program.room(4)
  const add = (fd: number): Made => program.call("fd_write", fd, one, 1, count)
  const take = (fd: number): Made => program.call("fd_read", fd, one, 1, count)

  const quiet = Array.from({ length: FILES }, () => made("eventfd", 0, 0))
  const ready = made("eventfd", 1, 0)
  const [alone, told] = [made("eventfd", 0, 0), made("eventfd", 0, 0)]
  const [some, none, waits, hears] = Array.from({ length: 4 }, () => made("epoll_create1", 0))
  program.once(...quiet.flatMap((fd) => [watch(some!, fd), watch(none!, fd)]))
  program.once(watch(some!, ready), watch(waits!, woken.fd), watch(hears!, told, EpollBit.ET))
  program.once(add(told))
  const hearsOne = finds(1, wait(hears!, 0n))
  program.once(take(told))
  const [timer, gone] = [made("timerfd_create", Clock.MONOTONIC, 0), program.room(TIME_WORDS * 8)]
  for (let word = 0; word < TIME_WORDS; word++) view.setBigInt64(gone + word * 8, 0n, true)
  view.setBigInt64(gone + 3 * 8, 1n, true)
  /** To a time that has gone. It comes once, because the core in TypeScript can't count all the times since then. */
  const setTimer = program.call("timerfd_settime", timer, TimerFlag.ABSTIME, gone, 0)
  program.once(setTimer)
  return {
    "poll, one file that is ready": { calls: [finds(1, poll(toRead(ready)))] },
    "poll, nine files, the last is ready": {
      calls: [finds(1, poll(...quiet.concat(ready).map(toRead)))],
    },
    "poll for no time, nothing is ready": {
      calls: [finds(1, poll(toRead(quiet[0]!), inTime(Clock.MONOTONIC, 0)))],
    },
    "poll that waits and is woken": { calls: [poll(toRead(woken.fd)), woken.read] },
    "epoll_wait, one of nine is ready": { calls: [finds(1, wait(some!, 0n))] },
    "epoll_wait for no time, nothing is ready": { calls: [finds(0, wait(none!, 0n))] },
    "epoll_wait that waits and is woken": { calls: [wait(waits!, FOR_EVER), woken.read] },
    "eventfd, written and read": { calls: [add(alone), take(alone)] },
    "eventfd, written, told by an epoll and read": { calls: [add(told), hearsOne, take(told)] },
    "timer, set to a time that has gone, asked and read": {
      calls: [setTimer, finds(1, poll(toRead(timer))), take(timer)],
    },
    "epoll_ctl, add and take away": {
      calls: [watch(waits!, ready), program.call("epoll_ctl", waits!, Ctl.DEL, ready, 0)],
    },
  }
}
