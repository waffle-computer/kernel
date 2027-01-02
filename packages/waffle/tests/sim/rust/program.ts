/**
 * The calls of a program on the kernel's core in Rust. No program runs here, so these do what the part beside one does, in
 * `crates/kernel/bridge`: they put its bytes on the stage or take them from there, wait, and make a step again until it is over.
 */
import type { WorkerKernel } from "../../../kernel/worker/task/binding.ts"
import type { HostCalls } from "../../../kernel/core/host-calls.ts"
import { Whence } from "../../../kernel/abi/wire.ts"
import { PROGRAM } from "../../../kernel/core/area.ts"
import { longOf } from "../../../kernel/core/reply.ts"
import { Answer, Claimed, Shown, Step } from "../../../kernel/core/shared-numbers.ts"
import { type Ctl, EVENT_BYTES as EPOLL_EVENT_BYTES } from "../../../kernel/tables/events.ts"
import type { LockKind, LockMode } from "../../../kernel/tables/file-locks.ts"
import type { MaskChange } from "../../../kernel/tables/process.ts"
import { PIPE_BUF } from "../../../kernel/tables/layout.ts"
import { untilWoken } from "../parts/tables.ts"
import { onceFree } from "./core.ts"

/** What `bridge` calls for a program. Where an answer has two numbers in it, this is the first, and `HostCalls.more` the second. */
export interface ProgramExports {
  read(caller: number, fd: number, bytes: number, how: number): number
  /** Takes out what a long read has shown, and answers 1, or 0 when somebody else has read it meanwhile. */
  finish_read(caller: number, fd: number, tail: number, bytes: number, how: number): number
  write(caller: number, fd: number, place: number, bytes: number, how: number): number
  /** Lends a block for a long write into an empty pipe, and answers for how many bytes. 0 when they go over the stage. */
  take_block(caller: number, fd: number, bytes: number, how: number, forSockets: number): number
  /** Gives it to the pipe, and answers 1, or 0 when somebody else has written meanwhile. */
  finish_write(caller: number, fd: number, block: number, bytes: number, how: number): number
  /** How a long write into a file begins. */
  take_pages(caller: number, fd: number, place: number, bytes: number, how: number): number
  /** For the Worker itself. Both answer where in memory they have written what they know, or a negative errno. */
  open_program(caller: number, pathBytes: number, ahead: number): number
  opened_program(caller: number, handle: number): number
  /** The second number says whether there is more to do. */
  truncate(caller: number, fd: number, size: bigint, how: number): number
  /**
   * How many bytes are left for the next steps of a long read, which says to each of them where in a file it is. One long number, see
   * `longOf`.
   */
  rest(caller: number): number
  lock(
    caller: number,
    fd: number,
    kind: LockKind,
    ask: Ask,
    mode: LockMode,
    whence: number,
    start: bigint,
    length: bigint,
    how: number,
  ): number
  /** One number, because it never waits. */
  epoll_control(
    caller: number,
    epoll: number,
    how: Ctl,
    fd: number,
    events: number,
    data: bigint,
  ): number
  epoll_wait(caller: number, epoll: number, most: number, how: number): number
  dup(caller: number, fd: number, target: number, exact: number, closesWithExec: number): number
  close(caller: number, fd: number): number
  /** Without the lock. It says `BUSY` when that is not enough, and then `set_mask` does it. */
  mask(caller: number, how: MaskChange, signals: number): number
  /** Answers 0 or 1. */
  is_called(caller: number): number
  pause(caller: number, how: number): number
  /** Where in memory it has written its answer: two numbers as in a reply, and then who has sent the signal. */
  take_signal_into(caller: number, signals: number, how: number): number
  kill(caller: number, pid: number, signal: number): number
  kill_group(caller: number, group: number, signal: number): number
}
const UPPER_HALF = 32n
/** The 64 bits that a program gives a watch as its number. */
export const wholeOf = (number: number, upper: number): bigint =>
  (BigInt(upper) << UPPER_HALF) | BigInt(number)
/** Puts a path where calls look for it, or so many bytes after that, and answers how long it is. */
export function stagePath({ stage }: HostCalls, path: string, from = 0): number {
  for (let i = 0; i < path.length; i++) stage[from + i] = path.charCodeAt(i)
  return path.length
}
/** An event as a program gets it: what there is to tell, and the two halves of the number that it gave the watch. */
type Told = readonly [events: number, number: number, upper: number]
/** So many of them from the stage. Behind the events there is a word that says nothing. */
export function eventsOn(stage: Uint8Array, count: number): readonly Told[] {
  const words = new Uint32Array(stage.slice(0, count * EPOLL_EVENT_BYTES).buffer)
  const size = EPOLL_EVENT_BYTES / words.BYTES_PER_ELEMENT
  return Array.from({ length: count }, (_, i): Told => {
    const [events, , number, upper] = words.subarray(i * size)
    return [events!, number!, upper!]
  })
}
/** Where in a file the bytes go. A pipe has no such places. */
export const AT_POSITION = -1
/** `LockAsk` in `crates/kernel/abi`. */
export enum Ask {
  SET = 1,
  SET_WAIT = 2,
}

/** Both are only for files. The part beside a program asks them at a pipe too, and goes on in the usual way then. */
function isNoFile(answer: number): void {
  if (answer !== Answer.NOT_HERE) throw new Error("the core in Rust takes a pipe for a file")
}

export class ProgramInRust {
  protected readonly core: HostCalls
  protected readonly calls: ProgramExports
  /** The thread may still have the open file of its call, or a note that it waits for a lock. */
  private isKept = false
  /** A step of the write has waited, so the next one goes on with the same call. */
  private hasWaited = false
  constructor(
    private readonly kernel: WorkerKernel,
    private readonly slot: number,
    /** Somebody has called the thread. It may be told to leave, and then this throws. */
    private readonly woken: () => void = () => {},
  ) {
    this.core = kernel.core!
    this.calls = this.core.kernel as unknown as ProgramExports
  }
  protected get caller(): number {
    return this.core.caller(this.slot)
  }
  /** Makes a call that waits for nothing but the lock. */
  protected onceFree(make: () => number): number {
    return onceFree(this.kernel, make)
  }
  /**
   * The Worker opens a file for itself, to start it. By which handle, or a negative errno. `HostCalls` also reads how long the file
   * is, in a way that the simulator doesn't have for shared memory.
   */
  openProgram(path: string, ahead = false): number {
    const { calls, caller, core } = this
    const open = () => calls.open_program(caller, stagePath(core, path), Number(ahead))
    return this.handleAt(ahead ? core.ahead(open) : this.onceFree(open))
  }
  /** Looks at it again. */
  openedProgram(handle: number, ahead: boolean): number {
    const { calls, caller } = this
    const check = () => calls.opened_program(caller, handle)
    return this.handleAt(ahead ? this.core.ahead(check) : this.onceFree(check))
  }
  private handleAt(address: number): number {
    if (address < 0) return address
    return this.kernel.words[address / Int32Array.BYTES_PER_ELEMENT + PROGRAM.HANDLE]!
  }
  /** Makes one step of a call until it is over. Its answer, or an errno below 0. */
  protected step(how: number, make: (how: number) => number): number {
    this.isKept ||= (how & Step.MORE) !== 0
    for (let now = how; ;) {
      const answer = make(now)
      if (answer === Answer.DONE) return this.core.more
      if (answer === Answer.BUSY) {
        this.kernel.awaitLock()
        continue
      }
      if (answer !== Answer.NOT_YET) return answer
      this.kernel.parkedAt = this.core.more | 0
      untilWoken(this.kernel, this.slot)
      this.woken()
      this.isKept = true
      this.hasWaited = true
      now |= Step.AGAIN
    }
  }
  /** Every call ends with this. */
  protected over(answer: number): number {
    if (this.isKept) this.core.releaseFiles(this.slot)
    this.isKept = false
    return answer
  }

  /** A long one takes several steps, and only the first of them waits. */
  read(fd: number, into: Uint8Array, report?: (count: number) => void): number {
    const count = this.readInto(fd, into)
    // Releasing files may take the lock again, but cannot change the answer.
    report?.(count)
    return this.over(count)
  }
  private readInto(fd: number, into: Uint8Array): number {
    const { core, calls, caller } = this
    let length: number = into.length > core.stage.length ? Step.MORE | Step.IN_PLACE : Step.WHOLE
    let done = 0
    for (;;) {
      const wanted = into.length - done
      let how = done > 0 ? length | Step.LATER : length
      const came = this.step(how, (now) => {
        how = now
        return calls.read(caller, fd, wanted, now)
      })
      if (came < 0) return done > 0 ? done : came
      const isShown = came > core.stage.length
      if (isShown && !this.takeShown(fd, into.subarray(done), came, how)) {
        length = Step.MORE
        continue
      }
      if (!isShown) into.set(core.stage.subarray(0, came), done)
      const isLong = came === core.stage.length && wanted > came
      if (done === 0 && isLong) isNoFile(Number(longOf(calls.rest(caller), core.more)))
      done += came
      if (isShown || came < Math.min(wanted, core.stage.length) || done === into.length) return done
    }
  }
  /** Copies what a step has shown without the lock, and takes it out. False when somebody else has read there meanwhile. */
  private takeShown(fd: number, into: Uint8Array, bytes: number, how: number): boolean {
    const { calls, caller, kernel } = this
    const { buffer } = kernel.words
    const [tail, first, firstBytes, rest] = this.shown()
    into.set(new Uint8Array(buffer, first, firstBytes))
    into.set(new Uint8Array(buffer, rest, bytes - firstBytes), firstBytes)
    return this.onceFree(() => calls.finish_read(caller, fd, tail, bytes, how)) > 0
  }
  private shown(): readonly [tail: number, first: number, firstBytes: number, rest: number] {
    const { words } = this.kernel
    const from = this.core.stage.byteOffset / Int32Array.BYTES_PER_ELEMENT
    const at = (which: number): number => words[from + which]! >>> 0
    return [at(Shown.TAIL), at(Shown.FIRST), at(Shown.FIRST_BYTES), at(Shown.REST)]
  }
  /**
   * One step of a write that has put `sent` of its bytes in already. Whoever makes it says with `endWrite` that it is over.
   * `returned` hears when a block has come to nothing and is free again, before the same bytes go over the stage.
   */
  write(fd: number, bytes: Uint8Array, sent: number, returned?: () => void): number {
    const { core, calls, caller } = this
    const length = bytes.length > PIPE_BUF ? Step.MORE : Step.WHOLE
    const left = bytes.subarray(sent, sent + core.stage.length)
    if (sent === 0 && bytes.length > left.length)
      isNoFile(calls.take_pages(caller, fd, AT_POSITION, bytes.length, length))
    // When the stage is full, the core hears of all that is still to come.
    const wanted = left.length === core.stage.length ? bytes.length - sent : left.length
    const how = sent > 0 ? length | Step.LATER : length
    this.hasWaited = false
    if (wanted > left.length) {
      const gone = this.throughBlock(fd, bytes.subarray(sent), how, returned)
      if (gone !== 0) return gone
    }
    return this.step(this.hasWaited ? how | Step.AGAIN : how, (now) => {
      core.stage.set(left)
      return calls.write(caller, fd, AT_POSITION, wanted, now)
    })
  }
  /** The same through a block, when the pipe is empty or will be after a wait. 0 when that is not so, and then nothing went. */
  private throughBlock(fd: number, bytes: Uint8Array, how: number, returned?: () => void): number {
    const { calls, caller, kernel } = this
    const room = this.step(how, (now) => calls.take_block(caller, fd, bytes.length, now, 0))
    if (room <= 0) return room
    const [block, place] = this.shown()
    new Uint8Array(kernel.words.buffer, place, room).set(bytes.subarray(0, room))
    const gone = this.onceFree(() => calls.finish_write(caller, fd, block, room, Step.AGAIN))
    if (gone > 0) return room
    returned?.()
    if (!this.hasWaited && (how & Step.LATER) === 0) this.core.releaseFiles(this.slot)
    return 0
  }
  endWrite(): void {
    this.over(0)
  }
  /** Takes everything out of a file, in as many steps as that needs. 0 or a negative errno. */
  empty(fd: number): number {
    const { calls, caller } = this
    let left = this.step(Step.MORE, (now) => calls.truncate(caller, fd, 0n, now))
    while (left > 0)
      left = this.step(Step.MORE | Step.LATER, (now) => calls.truncate(caller, fd, 0n, now))
    return this.over(left)
  }
  /** With a length of 0 it has no end. */
  lock(
    fd: number,
    kind: LockKind,
    ask: Ask,
    mode: LockMode,
    start: number,
    length: number,
  ): number {
    const { calls, caller } = this
    const [from, bytes] = [BigInt(start), BigInt(length)]
    const answer = this.step(0, (now) =>
      calls.lock(caller, fd, kind, ask, mode, Whence.SET, from, bytes, now),
    )
    return this.over(answer)
  }
  /** Begins, changes or ends a watch of `fd`, which tells the program this number of 64 bits. */
  control(
    epoll: number,
    how: Ctl,
    fd: number,
    events: number,
    number: number,
    upper: number,
  ): number {
    const { calls, caller } = this
    const data = wholeOf(number, upper)
    return this.onceFree(() => calls.epoll_control(caller, epoll, how, fd, events, data))
  }
  /** Sleeps until a watch has news. `tell` hears of at most so many. */
  wait(
    epoll: number,
    most: number,
    tell: (number: number, upper: number, events: number) => void,
  ): number {
    const { core, calls, caller } = this
    const told = this.step(0, (now) => calls.epoll_wait(caller, epoll, most, now))
    for (const [events, number, upper] of eventsOn(core.stage, Math.max(0, told)))
      tell(number, upper, events)
    return this.over(told)
  }

  /** The copy has the first free number from `target` on. */
  dup(fd: number, target: number): number {
    return this.onceFree(() => this.calls.dup(this.caller, fd, target, 0, 0))
  }
  close(fd: number): number {
    return this.onceFree(() => this.calls.close(this.caller, fd))
  }

  /**
   * The handlers that are due come before `set_mask`. `isDone` runs them. When it ends the program, nothing changes and this is true.
   */
  changeMask(how: MaskChange, signals: number, isDone: () => boolean): boolean {
    const { core, calls, caller, slot } = this
    const answer = calls.mask(caller, how, signals)
    if (answer === Answer.DONE) return false
    if (answer !== Answer.BUSY) throw new Error(`the core in Rust answers ${answer} to a mask`)
    if (isDone()) return true
    core.changeMask(slot, how, signals)
    return false
  }
  /** Every call of a program asks this at its end. When it is so, the program runs a handler, stops or leaves. */
  isCalled(): boolean {
    return this.calls.is_called(this.caller) !== 0
  }
  /** The signal whose handler begins now, or 0. */
  claimSignal(): number {
    return this.core.claimSignal(this.slot)?.signal ?? 0
  }
  /** As `pause` and `nanosleep` wait: only a signal ends it. */
  untilCalled(): void {
    this.calls.pause(this.caller, 0)
    this.kernel.parkedAt = this.core.more | 0
    if (!this.isCalled()) untilWoken(this.kernel, this.slot)
  }
  /** As `sigwait` waits: takes the next of these signals, although the thread holds it back. Answers the signal. */
  waitFor(signals: number): number {
    const { kernel, calls, caller, slot } = this
    for (;;) {
      const at = calls.take_signal_into(caller, signals, 0) / Int32Array.BYTES_PER_ELEMENT
      const [answer, value] = [kernel.words[at]!, kernel.words[at + 1]!]
      // 0 would stand for none.
      if (answer === Answer.DONE) return (value - 1) & Claimed.SIGNAL
      if (answer === Answer.BUSY) {
        kernel.awaitLock()
        continue
      }
      if (answer !== Answer.NOT_YET)
        throw new Error(`the core in Rust answers ${answer} to a wait for a signal`)
      kernel.parkedAt = value
      untilWoken(kernel, slot)
    }
  }
  kill(pid: number, signal: number): number {
    return this.onceFree(() => this.calls.kill(this.caller, pid, signal))
  }
  killGroup(group: number, signal: number): number {
    return this.onceFree(() => this.calls.kill_group(this.caller, group, signal))
  }
}
