/** What the host knows about the running task, including what to put aside during a signal handler. */
import {
  BLOCK,
  type ExecRequest,
  GONE,
  type SpawnRequest,
  type StringBlock,
} from "../../abi/calls.ts"
import { handling, isAskedToEnd } from "../../abi/handling.ts"
import { BYTES_PER_CALL, type Note, type Seat } from "../../abi/placement.ts"
import { EPIPE, Signal } from "../../abi/wire.ts"
import type { Kernel } from "../../core.ts"
import type { Scheduler } from "../../core/host/scheduler.ts"
import type { SystemImage } from "../../late/system-image.ts"
import { parentPid } from "../../tables/apps.ts"
import { exited, FD_PREOPEN, P } from "../../tables/layout.ts"
import { host } from "./host-calls.ts"
import type { PendingQuestions } from "./questions.ts"
import { type Lifecycle, spawnChild } from "./spawn.ts"
import { ForRoom, type Task } from "./task.ts"

type TaskKernel = Scheduler & {
  releaseFiles(slot: number): void
  readonly changes: Pick<Kernel, "endWaitAt" | "wakeAgain" | "tell" | "spawnChild" | "setSuspended">
}

interface TaskFiles {
  readonly questions: PendingQuestions
  callOver(slot: number): void
}

export class TaskCalls<K extends TaskKernel, S extends TaskFiles> {
  /** Calls and data that may still pass before the next look at the clock. */
  protected credit = 0
  /** Count a call that takes long as so many. The host sets it. */
  charge: (units: number) => void = () => {}
  /** Those who start programs from outside and take what these print within the write, by their process. See `Launch.atOnce`. */
  readonly atOnce = new Map<number, () => void>()

  /** While a spawned child is prepared, its parent, whose call that is. */
  caller: Task | undefined

  constructor(
    readonly kernel: K,
    readonly files: S,
    readonly image: SystemImage,
    protected readonly lifecycle: Lifecycle,
    private readonly ringAlarm: (kernel: K, slot: number) => number,
  ) {}

  // Turns

  gone(p: Task): boolean {
    // A program's start function runs before its instance has a process.
    if (host.calling) return false
    if (p.alarm !== Infinity) this.ring(p)
    return p.over !== undefined || this.kernel.isEnding(p.slot)
  }
  /** Every wait and every loop check asks `gone` first, so an alarm needs no timer of its own. */
  private ring(p: Task): void {
    if (performance.now() >= p.alarm) p.alarm = this.ringAlarm(this.kernel, p.slot)
  }
  inherited(p: Task): readonly number[] {
    return p.inherited
  }
  /** Never while the kernel calls a program's helpers: no handler may run there, and nothing can suspend. */
  deliverable(p: Task): boolean {
    return !host.calling && this.kernel.deliverable(p.slot)
  }
  isStopped(p: Task): boolean {
    return this.kernel.isStopped(p.slot)
  }
  /** With the TypeScript core a call that was stopped while it slept looks again before any handler runs, as it always did. */
  stops(p: Task): number {
    return this.kernel.core ? this.kernel.proc(p.home, P.Stops) : 0
  }
  /** Moving many bytes costs as much of a program's turn as many calls. */
  moves(bytes: number): void {
    this.credit -= 1 + bytes / BYTES_PER_CALL
  }
  spent(p: Task): boolean {
    if (host.calling || (this.credit > 0 && !this.kernel.proc(p.home, P.Stopped))) return false
    // A call that is over asks once more before it waits, so the answer has to stay the same until then.
    if (this.lifecycle.tick(p) === BLOCK) return true
    this.credit = this.lifecycle.meteredCalls || Infinity
    return false
  }
  tick(p: Task): number {
    return this.lifecycle.tick(p)
  }
  /** What calls note on the task and under its number. */
  noteOf(seat: Seat<Task>): Note {
    const clear = ({ proc }: Seat<Task>): void => {
      proc.ticket = 0
      proc.saves = false
      proc.deadline = Infinity
      proc.callers = undefined
      proc.rounds = undefined
      proc.needsRoom = ForRoom.NO
    }
    return {
      putAside: () => {
        const { proc } = seat
        const { ticket, saves, slot, callers, rounds } = proc
        const wasWoken = this.kernel.changes.endWaitAt(slot)
        const { questions } = this.files
        questions.putAside(slot)
        proc.startsAside.push(proc.starting)
        proc.starting = undefined
        clear(seat)
        return () => {
          questions.bringBack(slot)
          proc.starting?.close()
          proc.starting = proc.startsAside.pop()
          proc.ticket = ticket
          proc.saves = saves
          proc.callers = callers
          proc.rounds = rounds
          if (wasWoken) this.kernel.changes.wakeAgain(slot)
        }
      },
      forget: () => {
        clear(seat)
        seat.proc.starting?.close()
        seat.proc.starting = undefined
        this.files.callOver(seat.proc.slot)
      },
    }
  }

  /**
   * A call in Rust still keeps its file while it waits when the other threads have ended since it began. A handler that runs
   * meanwhile needs the room for its own calls, and it may jump away.
   */
  letGoOfKept(slot: number): void {
    if (this.kernel.proc(slot, P.Uses) !== 0) this.kernel.releaseFiles(slot)
  }
  /** A call that has begun in Rust goes on here, in the open file that it keeps. What `fd` means by now doesn't matter. */
  goOnWith(p: Task, fd: number): void {
    const file = this.kernel.proc(p.slot, P.Uses) - 1
    if (file >= 0) p.uses.push({ fd, file })
  }
  /** The same for a call with paths, which keeps the directories where they start. */
  goOnFrom(p: Task, from: number, to: number): void {
    this.goOnWith(p, from)
    const file = this.kernel.proc(p.slot, P.UsesToo) - 1
    if (file >= 0) p.uses.push({ fd: to, file })
  }
  /** What an import answers. Unless it has to wait, its open files are not used any more. */
  letGo<Result>(p: Task, result: Result): Result {
    if (p.uses.length === 0 || result === BLOCK) return result
    p.uses.length = 0
    this.kernel.releaseFiles(p.slot)
    return result
  }
  /** Nobody can read what a program writes. */
  brokenPipe(p: Task): number {
    // As on Linux, it is for the thread that wrote.
    this.kernel.changes.tell(p.slot, this.kernel.proc(p.slot, P.Thread), Signal.PIPE)
    return this.gone(p) ? GONE : -EPIPE
  }
  preopen(p: Task, fd: number): string | undefined {
    return this.kernel.fdWord(p.home, fd) & FD_PREOPEN ? "/" : undefined
  }
  argv(p: Task): StringBlock {
    return p.argv
  }
  environ(p: Task): StringBlock {
    return p.environ
  }
  pid(p: Task): number {
    return p.pid
  }
  ppid(p: Task): number {
    return parentPid(this.kernel, p.home)
  }
  exit(p: Task, code: number): number {
    p.over ??= exited(code)
    return GONE
  }
  exec(p: Task, request: ExecRequest): number {
    return this.lifecycle.exec(p, request)
  }
  spawn(p: Task, request: SpawnRequest): number {
    return this.lifecycle.spawn(p, request)
  }
  spawnChild(p: Task, request: SpawnRequest): number {
    return spawnChild(this.kernel.changes, p, request)
  }
  forkReserve(p: Task): number {
    return this.lifecycle.forkReserve(p)
  }
  forkResume(p: Task): number {
    return p.forkResult
  }
  /** Another thread, which begins with `argument`. Answers its number. */
  spawnThread(p: Task, argument: number): number {
    return this.lifecycle.spawnThread(p, argument)
  }
  /** Milliseconds that this thread has computed, or with `all` its whole process. */
  cpuTime(p: Task, all: boolean): number {
    return this.lifecycle.cpuTime(p, all)
  }

  cutShort(p: Task, restarts: boolean): boolean {
    if (!this.kernel.isPutOff(p.slot)) return false
    p.restarts = restarts
    return true
  }
  putMaskAside({ slot }: Task): (() => void) | undefined {
    const { kernel } = this
    if (!kernel.proc(slot, P.Suspended)) return undefined
    const saved = kernel.proc(slot, P.SavedMask)
    kernel.changes.setSuspended(slot, 0, saved)
    return () => kernel.changes.setSuspended(slot, 1, saved)
  }
  handling(p: Task): () => boolean {
    return handling(p)
  }
  takeAskedPage({ slot }: Task): boolean {
    return this.files.questions.takeAsker(slot)
  }
  leaveSpawn(p: Task): void {
    this.lifecycle.leaveSpawn(p)
  }
  isAskedToEnd(p: Task): boolean {
    return isAskedToEnd(this.kernel, p)
  }
}
