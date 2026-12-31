/** What a call that is made in Rust needs JavaScript for: putting the program's stack aside until its wake word moves, and running its signal handlers. */
import { ofShared, ofWall } from "../../store/clock.ts"
import { BLOCK, GONE } from "../abi/calls.ts"
import {
  NO_DEADLINE,
  type BlockingImport,
  type Placement,
  Restart,
  type Seat,
} from "../abi/placement.ts"
import { EINTR } from "../abi/wire.ts"
import type { WorkerCalls } from "../worker/task/binding.ts"
import { alarmOf } from "../tables/alarms.ts"
import type { Task } from "../worker/task/task.ts"
import type { FileParts, MappedImports } from "../shared-memory/entry/contract.ts"
import { noPartNeeded } from "../shared-memory/needs.ts"
import { handles } from "../abi/handling.ts"

/** Synchronous reentry into the bridge, from the promise that owns this transfer. */
export type ResumeTransfer = (
  fd: number,
  at: number,
  left: number,
  how: number,
  socket: number,
  until: number,
  before: number,
) => number

/** Imports of the module beside a program, see `host` in `crates/kernel/bridge/src/host.rs`. */
export type Waits = Readonly<
  Record<
    | "wait"
    | "wait_once"
    | "wait_on"
    | "transfer"
    | "wait_again"
    | "renew"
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
    | "pause"
    | "mapping_work"
    | "mapping_futex"
    | "file_need"
    | "file_take"
    | "file_wait"
    | "file_finish",
    WebAssembly.ImportValue
  >
>

/** The thread has set or stopped the alarm of its process, so its Worker has to know when it rings. */
export function seeToAlarm({ kernel }: WorkerCalls, p: Task): void {
  p.alarm = alarmOf(kernel, p.slot)
}
const interrupted = (): number => EINTR
/** The bridge ignores the result at the end of a call, but needs it before a masked wait. */
export function handlerCheck(seat: Seat<Task>, calls: WorkerCalls): BlockingImport {
  return {
    arity: 0,
    restart: Restart.NOINTR,
    interrupted,
    call: () => (calls.gone(seat.proc) ? GONE : 0),
    settled: (result, _restarts, _a, _b, cancelled) => (cancelled ? EINTR : result),
  }
}
/** A handled signal ends a partially completed transfer, even with SA_RESTART.
 * Return the complemented count as an unsigned number so that it cannot be mistaken
 * for BLOCK or GONE before Wasm converts it back to an i32. */
function transfer(seat: Seat<Task>, resume: ResumeTransfer): BlockingImport {
  return {
    arity: 5,
    restart: Restart.NOHAND,
    interrupted: () => ~seat.progress >>> 0,
    // After the last wake the bridge releases the file and writes the count before it runs handlers.
    isQuiet: () => seat.deadline === NO_DEADLINE,
    call(fd, at, bytes, how, socket) {
      if (seat.deadline === NO_DEADLINE) {
        seat.deadline = seat.proc.deadline
        return BLOCK
      }
      const done = seat.progress
      const step = resume(fd, at + done, bytes - done, how, socket, seat.deadline, done)
      if (step >= 0) return done + step
      seat.progress += ~step
      return BLOCK
    },
  }
}

/** The kernel has let a program map a file in a Worker that has nothing for that. */
const unmapped = (() => {
  throw new Error("This Worker has no part in mapped files")
}) as WebAssembly.ImportValue
const NO_WORK = { mapping_work: unmapped, mapping_futex: unmapped } as const
const NO_FILES = {
  file_take: unmapped,
  file_wait: unmapped,
  file_finish: unmapped,
} as const

/**
 * Until a part of a file is free. As on Linux no handler runs inside a read or a write of a file: it could put another file where the
 * descriptor is, and the rest of the call would go there. Those that are due run at the end of the program's call, see `called`.
 */
export function fileWait(seat: Seat<Task>, files: FileParts): BlockingImport {
  /** Whose last look has found nothing. After a kill nobody says that its call is over, and the next process can have its slot. */
  let waiting: Task | undefined
  return {
    arity: 2,
    restart: Restart.NOINTR,
    isQuiet: () => true,
    interrupted() {
      waiting = undefined
      return EINTR
    },
    call(caller, part) {
      const { proc } = seat
      if (waiting !== proc) files.forget(proc.slot)
      waiting = undefined
      const answer = files.wait(caller, part)
      if (answer !== BLOCK) return answer
      waiting = proc
      // An earlier wait of this program can have left others.
      proc.deadline = Infinity
      proc.forChild = false
      return BLOCK
    },
  }
}
/** The calls of a file that somebody has mapped. They are for every program, also for one that maps nothing itself. */
const fileCalls = (
  seat: Seat<Task>,
  placement: Placement<Task>,
  files: FileParts,
): Pick<Waits, keyof typeof NO_FILES | "file_need"> => ({
  file_need: files.need as WebAssembly.ImportValue,
  file_take: files.take as WebAssembly.ImportValue,
  file_finish: files.finish as WebAssembly.ImportValue,
  file_wait: placement.blocking(seat, fileWait(seat, files)),
})

export function waitsOf(
  seat: Seat<Task>,
  calls: WorkerCalls,
  placement: Placement<Task>,
  resume: ResumeTransfer,
  { files, work }: MappedImports = { files: undefined, work: undefined },
): Waits {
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
    transfer: placement.blocking(seat, transfer(seat, resume)),
    wait_again: ((seen: number, until: number) => {
      calls.kernel.parkedAt = seen
      seat.proc.deadline = until
      seat.proc.forChild = false
    }) as WebAssembly.ImportValue,
    renew: (() => Number(placement.renew(seat) === BLOCK)) as WebAssembly.ImportValue,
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
    ...(work ?? NO_WORK),
    // Every call that waits for the disk asks this first.
    file_need: (() => noPartNeeded(calls.kernel.core!.stage)) as WebAssembly.ImportValue,
    ...(files ? fileCalls(seat, placement, files) : NO_FILES),
  }
}
