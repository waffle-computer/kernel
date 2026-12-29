/** What a call that is made in Rust needs JavaScript for: putting the program's stack aside until its wake word moves, and running its signal handlers. */
import { ofShared, ofWall } from "../../store/clock.ts"
import { BLOCK, GONE } from "../abi/calls.ts"
import { NO_DEADLINE, type BlockingImport, type Placement, Restart, type Seat } from "../abi/placement.ts"
import { EINTR } from "../abi/wire.ts"
import type { CombinedCalls } from "../core-ts/combined/calls.ts"
import { alarmOf } from "../core-ts/combined/kernel/alarms.ts"
import type { Task } from "../core-ts/combined/task.ts"
import { handles } from "./handling.ts"

/** Imports of the module beside a program, see `host` in `crates/kernel/bridge/src/host.rs`. */
export type ResumeWrite = (fd: number, from: number, left: number, socket: number) => number
export type Waits = {
  readonly writing?: (resume: ResumeWrite) => WebAssembly.ImportValue
  readonly wait_again?: WebAssembly.ImportValue
} & Readonly<
  Record<
    | "wait"
    | "wait_once"
    | "wait_on"
    | "called"
    | "now"
    | "of_shared"
    | "of_wall"
    | "may_sleep"
    | "wait_for_lock"
    | "let_go"
    | "alarm_is_set"
    | "handles"
    | "broken_pipe"
    | "progress"
    | "go_on_from"
    | "pause",
    WebAssembly.ImportValue
  >
>

/** The thread has set or stopped the alarm of its process, so its Worker has to know when it rings. */
export function seeToAlarm({ kernel }: CombinedCalls, p: Task): void {
  p.alarm = alarmOf(kernel, p.slot)
}
const interrupted = (): number => EINTR
/** The bridge ignores the result at the end of a call, but needs it before a masked wait. */
export function handlerCheck(seat: Seat<Task>, calls: CombinedCalls): BlockingImport {
  return {
    arity: 0,
    restart: Restart.NOINTR,
    interrupted,
    call: () => (calls.gone(seat.proc) ? GONE : 0),
    settled: (result, _restarts, _a, _b, cancelled) => (cancelled ? EINTR : result),
  }
}
export function waitsOf(seat: Seat<Task>, calls: CombinedCalls, placement: Placement<Task>): Waits {
  const letGo = (): void => calls.kernel.releaseFiles(seat.proc.slot)
  // A wait is a part of the program's call and not its end, so it is an import that seldom waits: that one leaves alone what the
  // call has noted. Asked first, it has to wait. Asked again, the wait is over, and the program makes its call once more. After an
  // exception between the two the next wait is over at once, and its call only looks once more.
  let isAsked = false
  const left = { isLeft: false }
  seat.notes.push({
    // The calls of a handler use files of their own. The call that waits looks its descriptor up anew after that, as on Linux. And
    // a wait in the handler must not count as the answer to this one, or the call would sleep on what the handler has changed.
    // Nor does the program wait for a lock meanwhile, which it would seem to.
    putAside() {
      letGo()
      const [was, wasLeft] = [isAsked, left.isLeft]
      isAsked = left.isLeft = false
      return () => {
        isAsked = was
        left.isLeft = wasLeft
      }
    },
    forget: () => void (isAsked = left.isLeft = false),
  })
  const ask = ((seen: number, until: number, isForChild: number, isAgain: number): number => {
    isAsked = !isAsked
    if (!isAsked) return 0
    // An earlier call may have found what it waited for right after the program had left a signal.
    if (!isAgain) left.isLeft = false
    calls.kernel.parkedAt = seen
    seat.proc.deadline = until
    seat.proc.forChild = isForChild !== 0
    return BLOCK
  }) as WebAssembly.ImportValue
  const wait = (restart: Restart): WebAssembly.ImportValue =>
    placement.plain(seat, ask, "idii", { restart, interrupted, left })
  const brokenPipe = (): number => {
    const result = calls.brokenPipe(seat.proc)
    return result === GONE ? GONE : -result
  }
  return {
    writing: (resume) => placement.blocking(seat, {
      arity: 5,
      restart: Restart.NOHAND,
      interrupted: () => seat.progress || -1,
      call(seen, fd, at, leftBytes, socket) {
        if (seat.deadline === NO_DEADLINE) {
          seat.deadline = seat.proc.deadline = Infinity
          calls.kernel.parkedAt = seen
          seat.proc.forChild = false
          return BLOCK
        }
        const result = resume(fd, at + seat.progress, leftBytes - seat.progress, socket)
        if (result >= 0) return seat.progress + result
        seat.progress += ~result
        seat.proc.deadline = Infinity
        return BLOCK
      },
    }),
    wait_again: ((seen: number) => {calls.kernel.parkedAt = seen}) as WebAssembly.ImportValue,
    wait: wait(Restart.SYS),
    wait_once: wait(Restart.NOHAND),
    wait_on: wait(Restart.NOINTR),
    // The handlers that are due run at the end of every call, and before that a program that is stopped waits to go on.
    called: placement.blocking(seat, handlerCheck(seat, calls)),
    now: (() => performance.now()) as WebAssembly.ImportValue,
    of_shared: ofShared as WebAssembly.ImportValue,
    of_wall: ofWall as WebAssembly.ImportValue,
    may_sleep: (() => 1) as WebAssembly.ImportValue,
    wait_for_lock: (() => calls.kernel.awaitLock()) as WebAssembly.ImportValue,
    let_go: letGo as WebAssembly.ImportValue,
    alarm_is_set: (() => seeToAlarm(calls, seat.proc)) as WebAssembly.ImportValue,
    handles: ((signal: number) => handles(seat.proc, signal)) as WebAssembly.ImportValue,
    broken_pipe: placement.blocking(seat, {
      arity: 0,
      restart: Restart.NOINTR,
      interrupted,
      call: brokenPipe,
    }),
    progress: ((bytes: number, fd: number) => {
      calls.goOnWith(seat.proc, fd)
      // Last, so that an exception before it leaves no half of this.
      seat.progress = bytes
    }) as WebAssembly.ImportValue,
    go_on_from: ((from: number, to: number) =>
      calls.goOnFrom(seat.proc, from, to)) as WebAssembly.ImportValue,
    pause: placement.pause(seat),
  }
}
