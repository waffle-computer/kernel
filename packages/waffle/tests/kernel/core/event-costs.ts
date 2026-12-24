/** What `two-builds.ts` times of the calls that wait for several files at once. */
import { Sub } from "../../../kernel/abi/imports.ts"
import { Clock } from "../../../kernel/abi/wire.ts"
import { Ctl } from "../../../kernel/core-ts/terminals/kernel/epoll.ts"
import { Hand } from "../../../../../lab/combined/core/cases.ts"
import { eventsOf } from "./eventful.ts"
import { EventProgram } from "./eventful-program.ts"
import { type Asked, inTime, putQuestions, toRead } from "./polling.ts"
import { ANSWERS, OUT, PROC, QUESTIONS, WASI } from "./program.ts"

const FILES = 8
const MOST_EVENTS = 64
const must = (what: string, got: number | undefined, wanted: number): void => {
  if (got !== wanted) throw new Error(`${what}: ${String(got)}`)
}

/** Its calls find in memory what an earlier one has left there, as in a program that asks the same again and again. */
class Repeating extends EventProgram {
  private questions = QUESTIONS
  private answered(what: string, errno: number | undefined, count: number): void {
    must(what, errno, 0)
    must(what, this.moved, count)
  }
  polls(count: number, ...asked: readonly Asked[]): () => void {
    const at = this.questions
    this.questions += asked.length * Sub.BYTES
    putQuestions(this.view, at, asked)
    return () => {
      const errno = this.call(WASI, "poll_oneoff", at, ANSWERS, asked.length, OUT)
      this.answered("poll", errno, count)
    }
  }
  waits(epoll: number, count: number, ns: bigint): () => void {
    return () => {
      const errno = this.call(PROC, "epoll_pwait", epoll, ANSWERS, MOST_EVENTS, ns, 0, OUT)
      this.answered("epoll_wait", errno, count)
    }
  }
}

/** They have a process of their own, because a `fork` copies all that its process has open. */
export function eventThings(): Readonly<Record<string, () => void>> {
  const h = new Hand(false)
  eventsOf(h.world)
  const [program, waker] = [new Repeating(h), new EventProgram(h)]
  const quiet = Array.from({ length: FILES }, () => program.eventfd(0)!)
  const ready = program.eventfd(1)!
  const woken = program.eventfd(0)!
  const [some, none, waits] = [program.epoll()!, program.epoll()!, program.epoll()!]
  for (const fd of quiet) {
    must("epoll_ctl", program.watch(some, fd), 0)
    must("epoll_ctl", program.watch(none, fd), 0)
  }
  must("epoll_ctl", program.watch(some, ready), 0)
  must("epoll_ctl", program.watch(waits, woken), 0)
  program.onPark = () => must("wake", waker.add(woken, 1n), 0)
  const takes = (): void => must("take", Number(program.take(woken)), 1)
  const pollsWoken = program.polls(1, toRead(woken))
  const epollWoken = program.waits(waits, 1, -1n)
  return {
    "poll, one file that is ready": program.polls(1, toRead(ready)),
    "poll, nine files, the last is ready": program.polls(1, ...quiet.concat(ready).map(toRead)),
    "poll for no time, nothing is ready": program.polls(
      1,
      toRead(quiet[0]!),
      inTime(Clock.MONOTONIC, 0),
    ),
    "poll that waits and is woken": () => {
      pollsWoken()
      takes()
    },
    "epoll_wait, one of nine is ready": program.waits(some, 1, 0n),
    "epoll_wait for no time, nothing is ready": program.waits(none, 0, 0n),
    "epoll_wait that waits and is woken": () => {
      epollWoken()
      takes()
    },
    "epoll_ctl, add and take away": () => {
      must("add", program.watch(waits, ready), 0)
      must("take away", program.control(waits, Ctl.DEL, ready), 0)
    },
    "eventfd, there and back": () => {
      must("give", program.add(woken, 1n), 0)
      takes()
    },
  }
}
