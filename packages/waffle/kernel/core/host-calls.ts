/** The calls of the module that a Worker makes by itself, and not for a call of a program. */
import type { AlarmSetting } from "../tables/alarms.ts"
import {
  type ChildStart,
  type JobRequest,
  type MemoryLimits,
  type MemoryNeeds,
  type MemoryRoom,
  WaitResult,
  PipeEnds,
} from "../tables/process.ts"
import type { SharedLock } from "../tables/shared-lock.ts"
import {
  Errno,
  FIRST_UMASK,
  HOME,
  type Job,
  NONE,
  P,
  PAGE_OWNER,
  PROC_BASE,
} from "../tables/layout.ts"
import type { BrokenTables } from "./broken-tables.ts"
import { sharedNow } from "../../store/clock.ts"
import { nsAt } from "../../store/time.ts"
import { NAME_BYTES, type Runs } from "../tables/commands.ts"
import { BLOCK } from "../abi/calls.ts"
import { byteString } from "../abi/wire.ts"
import type { FileParts } from "../shared-memory/files/parts.ts"
import type { SteppedResize } from "../shared-memory/files/resize.ts"
import { AREA, PROGRAM } from "./area.ts"
import { answerOf, valueOf } from "./reply.ts"
import {
  Answer,
  Caller,
  Claimed,
  OpenHas,
  OpenHow,
  SocketFacts,
  SpawnHow,
  Step,
  TakenOver,
} from "./shared-numbers.ts"
import { keyOf, type ProgramFacts } from "../worker/task/program-facts.ts"
import { type Filling, NO_THREAD, Unfinished } from "../worker/task/unfinished.ts"

const WORD_BYTES = Int32Array.BYTES_PER_ELEMENT
/** The words of a job: its kind, program, block, value, bytes, arena and from. */
type JobWords = [number, number, number, number, number, number, number]
const wordsOf = (job: JobRequest): JobWords => [
  job.kind,
  job.module,
  job.block,
  job.value,
  job.bytes,
  job.arena,
  job.from,
]
/** A negative reply rejects the host's request. Returning false could send the job through TypeScript. */
function jobAnswer(answer: number): number {
  if (answer < 0) throw new RangeError(`Invalid job kind (errno ${-answer})`)
  return answer
}
/** With whom and with what a program of the page begins. `NONE` stands for no terminal, and for a descriptor that is closed. */
export interface StartedWith {
  readonly uid: number
  readonly gid: number
  readonly terminal: number
  readonly gateway: number
  readonly descriptors: readonly [number, number, number]
  /** It is process number 1 of its system. */
  readonly isFirst: boolean
}
/** Block, bytes, user, group, terminal, gateway, the three descriptors and whether it is the first one. */
type StartWords = readonly [
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
]
/** Bits of `SpawnHow`, the group, the mask and the signals without a handler. */
type ChildWords = readonly [number, number, number, number]
/** The contents of a file, and what stands for them while they are elsewhere. */
export interface Contents {
  readonly bytes: Uint8Array
  readonly source: Int32Array
}
/** What an `open` asks for. */
export interface Opens {
  /** Preview 1's flags, with those that Waffle adds. */
  readonly flags: number
  /** Bits of `Access`. */
  readonly access: number
  readonly follow: boolean
  /** The flags of the open file. */
  readonly fdFlags: number
  readonly mode: number
}
/** A long file that `open` has opened, and makes empty before it answers. */
interface Emptying {
  readonly fd: number
  /** When programs have mapped several parts of it. */
  resize: SteppedResize | undefined
}
/** Two descriptors: the one to read from, and the one to write to. */
export type PipePair = readonly [read: number, write: number]
/** What `wait` said: a number of `Answer` or a negative errno, then the child, or the wake word to wait for, and its status. */
export interface Waited {
  readonly answer: number
  readonly value: number
  readonly status: number
}
/** What the page may know of one of its sockets. */
export interface SocketLook {
  /** The number that the file of its name has. */
  readonly number: number
  /** The bits of `Shut`. */
  readonly shut: number
  /** Nobody can read any more what it sends. */
  readonly isGone: boolean
  /**
   * The process at the other end, or for datagrams the one that has sent the first that waits, or 0. Then its user, its group, and
   * the number of the gateway that its own connections go through.
   */
  readonly pid: number
  readonly uid: number
  readonly gid: number
  readonly gateway: number
  /** Which program the process at the other end ran when it connected, as `P.Executed` counts them, or 0. */
  readonly image: number
  /** Where a connection to another computer goes. */
  readonly port: number
  readonly host: Uint8Array
}
/** A name for a socket of the page, which is also the name of a file. */
export interface SocketName {
  /** One name in a directory, as the store has it. */
  readonly name: string
  /** Whose file it is. That user must be allowed to make it. */
  readonly uid: number
  readonly gid: number
}
/** What `bindToFile` answers. */
export interface Bound {
  /** 0, a negative errno, or a number of `Answer`. */
  readonly answer: number
  /** The number that no other file of its volume ever gets, below 0 for one in memory. Or 0 when none was made. */
  readonly inode: number
}
/** What the module offers to the Worker around it. */
export interface KernelExports {
  finish_memfd(caller: number, fd: number): number
  fork(caller: number, now: number): number
  spawn_child(caller: number, now: number, ...start: ChildWords): number
  end(caller: number, status: number, now: number): number
  reap(caller: number): number
  give_pages_back(caller: number): number
  look_after(caller: number): number
  make_terminal(
    caller: number,
    rows: number,
    columns: number,
    owner: number,
    unseen: number,
  ): number
  open_side(caller: number, terminal: number, flags: number): number
  take_rest(caller: number, terminal: number): number
  forget_child(caller: number): number
  spawn_thread(
    caller: number,
    program: number,
    argument: number,
    versionLow: number,
    versionHigh: number,
    now: number,
  ): number
  hold_threads(caller: number): number
  release_threads(caller: number): number
  send_job(caller: number, to: number, now: number, ...job: JobWords): number
  next_job(caller: number, mayQueue: number, now: number): number
  finish_job(caller: number): number
  add_program(caller: number, program: number, kind: number): number
  reserve(caller: number, bytes: number): number
  release_blocks(caller: number, first: number, bytes: number): number
  prepare_exec(caller: number): number
  close_program(caller: number): number
  let_go(caller: number): number
  unlock_ranges(caller: number, inode: number): number
  close(caller: number, fd: number): number
  close_with_exec(caller: number, fd: number, closes: number): number
  dup(caller: number, fd: number, target: number, exact: number, closesWithExec: number): number
  pipe(caller: number, flags: number): number
  pipes(caller: number, count: number, deferred: number): number
  input_demand(caller: number, fd: number): number
  open_staged(caller: number, flags: number, how: number, mode: number, bytes: number): number
  chdir_staged(caller: number, bytes: number): number
  fchdir(caller: number, fd: number): number
  getcwd(caller: number): number
  settle_in(caller: number): number
  find_program(caller: number, bytes: number): number
  open_program(caller: number, bytes: number, ahead: number): number
  opened_program(caller: number, handle: number): number
  read_program(caller: number, handle: number, position: number, bytes: number): number
  take_to_fill(caller: number, row: number, file: number, program: number, first: number): number
  fill(caller: number, row: number, file: number, program: number, first: number): number
  keep_waiting(caller: number, row: number): number
  keep_program(caller: number, handle: number): number
  forget_program(caller: number, handle: number): number
  replace(caller: number, only: number, ...more: [...JobWords, number, number]): number
  runs(caller: number, pathBytes: number, argumentBytes: number): number
  release_memory(caller: number): number
  keep_memory(
    caller: number,
    useful: number,
    preferred: number,
    pages: number,
    most: number,
    spare: number,
    tables: number,
    shared: number,
    all: number,
  ): number
  made_memory(caller: number, pages: number): number
  use_memory(caller: number): number
  give_up_memory(caller: number): number
  pass_kept(caller: number, to: number): number
  count_growth(
    caller: number,
    memory: number,
    delta: number,
    shared: number,
    pages: number,
    small: number,
    spare: number,
  ): number
  undo_growth(caller: number, memory: number, delta: number): number
  learn_memory(caller: number, memory: number): number
  pass_memory(caller: number, to: number): number
  create_host(caller: number, uid: number, gid: number, mask: number, now: number): number
  wait_into(caller: number, which: number, id: number, how: number): number
  kill(caller: number, pid: number, signal: number): number
  thread_kill(caller: number, thread: number, signal: number): number
  leave_wait(caller: number): number
  wake_again(caller: number): number
  stood_still(caller: number): number
  critical(caller: number, begins: number): number
  set_mask(caller: number, change: number, signals: number): number
  suspend(caller: number, hasMask: number, signals: number): number
  end_suspend(caller: number): number
  set_suspended(caller: number, isSuspended: number, saved: number): number
  claim_signal(caller: number): number
  signal_process(
    caller: number,
    pid: number,
    signal: number,
    slot: number,
    stopFirst: number,
  ): number
  signal_group(caller: number, group: number, signal: number): number
  exchange_alarm(caller: number, changes: number, left: number, every: number): number
  ring_alarm(caller: number): number
  run_time(caller: number, isWhole: number): number
  start_for(caller: number, now: number, ...how: StartWords): number
  end_app(caller: number, app: number, signal: number): number
  app_count(caller: number, app: number): number
  has_begun(caller: number): number
  be_first(caller: number): number
  reboot(caller: number, command: number): number
  force_stop(caller: number): number
  end_everybody(caller: number): number
  mount(caller: number, mode: number, pages: number, ownRoom: number, bytes: number): number
  unmount(caller: number, bytes: number): number
  sweep(caller: number, from: number): number
  whole_text(caller: number, handle: number): number
  condemn(caller: number, gone: number, now: number): number
  take_over(caller: number, gone: number): number
  bury(caller: number, gone: number, now: number): number
  revive(caller: number, gone: number): number
  end_disk_waits(caller: number): number
  lose_disk(caller: number): number
  watch_for_page(caller: number, fd: number): number
  end_resting(caller: number, worker: number, stamp: number): number
  dismiss_all(caller: number): number
  dial(caller: number, fd: number, bytes: number, server: number): number
  open_gateway(caller: number, fd: number): number
  settle(caller: number, fd: number, errno: number): number
  bind_to_file(caller: number, fd: number, bytes: number, uid: number, gid: number): number
  look_at_socket(caller: number, fd: number): number
  // For a folder of the computer, see `outside_calls.rs` of the core.
  outside_open(caller: number, fd: number): number
  outside_cwd(caller: number): number
  outside_row(caller: number, file: number): number
  outside_path(caller: number, directory: number): number
  outside_reserve(
    caller: number,
    directory: number,
    ticket: number,
    type: number,
    flags: number,
    closesWithExec: number,
  ): number
  outside_opened(caller: number, file: number, ticket: number, number: number): number
  outside_take_back(caller: number, fd: number, ticket: number): number
  outside_work_in(caller: number, directory: number, ticket: number, type: number): number
  outside_keep(caller: number, directory: number, ticket: number, type: number): number
  outside_set_flags(caller: number, fd: number, ticket: number, flags: number): number
}
/** These need no lock, so they always do what they are asked for. */
export interface WithoutLock {
  holds_back(caller: number, bits: number): number
  is_brought_alone(caller: number, what: bigint): number
  abandon(caller: number, now: number): undefined
  release_retired(caller: number, gone: number): undefined
  count_memory(caller: number, pages: number): number
  count_memories(caller: number, change: number): number
  limit_memories(pages: number): undefined
  reserve_memory(caller: number, pages: number, most: number): number
  set_memory_pages(memory: number, pages: number): undefined
  grow_memory(memory: number, from: number, to: number): number
  starve(caller: number, isExhausted: number): number
  asked_over(caller: number): undefined
  be_ready(caller: number): undefined
  set_idle(caller: number, isIdle: number): undefined
  set_load(caller: number, processes: number): undefined
  set_active(caller: number, processes: number): undefined
  set_spare(caller: number, isNeeded: number): undefined
  set_running(caller: number, runs: number): undefined
  ran(caller: number, worker: number, thread: number, pages: number): undefined
  falls_asleep(caller: number, seen: number): undefined
  wakes_up(caller: number): undefined
  wake_thread(caller: number): undefined
  take_woken(caller: number, behind: number): number
  demand_worker(): undefined
  set_room(workers: number): undefined
  allow(worker: number, birth: number): undefined
  answer(caller: number, number: number, errno: number): number
  type_keys(caller: number, terminal: number, bytes: number): number
  look_at_terminal(caller: number, terminal: number, bytes: number): number
  ask_size(terminal: number, rows: number, columns: number): undefined
  ask_end(terminal: number): undefined
  has_left(terminal: number): number
  outside_who(caller: number): undefined
}

/** The number of an open file whose size changes in several steps, what the next step gives it, and the bits of `Step`. */
type Cut = [caller: number, fd: number, size: bigint, how: number]
/** What the module offers with an answer of two numbers, see `answerOf`. */
export interface InSteps {
  /** The second number says whether there is more to do. */
  truncate(...given: Cut): bigint
  /** One number: for what to wait with `is_brought`, or an errno below zero. */
  ask_disk(caller: number, asked: number): bigint
  ask_disk_alone(caller: number, asked: number): bigint
  is_brought(caller: number, what: bigint): bigint
  /** The second number is 0, or the program of the image that has to be copied into the file which `asked_file` tells. */
  ask(caller: number): bigint
  /** The number of a file, and its row above that. */
  asked_file(caller: number): bigint
  finish_open_for(waiter: number, child: number, closesWithExec: number): bigint
}
/** Nobody waits in the calls here that take no `Unfinished`, so they may not need the disk. */
const needsDisk = (name: string): Error => new Error(`${name} needs something from the disk`)

/** V8 and JavaScriptCore throw a `RangeError`, and Firefox an error of its own. */
export const isOutOfStack = (error: unknown): boolean =>
  /call stack|too much recursion/.test(String(error))
/** Also when the page has to bring a name first, because nobody waits for that here. */
const isForTypescript = (answer: number): boolean =>
  answer === Answer.NOT_HERE || answer === Answer.FROM_PAGE

const orThere = (answer: number): number | undefined =>
  isForTypescript(answer) || answer === Answer.NEEDS ? undefined : answer

/** Rust rejected the packed caller before starting a change. There is nothing to abandon. */
export class InvalidCaller extends RangeError {}

/** All of them take the lock by themselves, so nobody calls one who has it already. */
export abstract class HostCalls {
  abstract readonly kernel: WebAssembly.Exports
  abstract readonly worker: number
  /** Serve pending terminal notes after a host-side unlock. */
  abstract lookAfter(): void
  /** The memory with the tables. */
  protected abstract readonly words: Int32Array
  /** Where this Worker's calls put bytes on their way between a program and the tables. */
  abstract readonly stage: Uint8Array
  protected abstract readonly around: {
    /** Waits until the lock is free. Whoever calls it takes the lock by itself then. */
    awaitLock(): void
    /** The wake word of a thread that has to wait, as it was before anybody could wake it. */
    parkedAt: number
    /** The page may not wait for the lock. */
    readonly mutex?: { readonly mayPark: boolean } | undefined
    /** The file store, which notes things about a change that it is making. */
    readonly handles?: { forgetChange(): void } | undefined
    /** Why the call was cut off, when it was because the tables are broken. */
    readonly broken?: Pick<BrokenTables, "found" | "mustBeWhole"> | undefined
  }

  /** Makes the calls that can find bytes in a file that programs have mapped, once this Worker has the buffers of these. */
  mapped: Pick<FileParts, "through" | "drop" | "resizeOf"> | undefined

  /** A call of this process that has waited for the disk is over, so what the disk has answered is of no use any more. */
  abstract fileOver(slot: number): void

  private get calls(): KernelExports {
    return this.kernel as unknown as KernelExports
  }
  private get steps(): InSteps {
    return this.kernel as unknown as InSteps
  }
  /** Seal the private descriptor and reduce its rights before handing it to a listener. */
  finishMemfd(slot: number, fd: number): number | undefined {
    return this.call("finish_memfd", this.caller(slot), fd)
  }
  caller(slot: number): number {
    return slot | (this.worker << Caller.SLOT_BITS)
  }
  /** `undefined` when TypeScript has to make the call, with nothing changed. */
  protected call<Name extends keyof KernelExports>(
    name: Name,
    ...given: Parameters<KernelExports[Name]>
  ): number | undefined {
    const answer = this.locked(name, ...given)
    if (answer === Answer.NEEDS) throw needsDisk(name)
    return isForTypescript(answer) ? undefined : answer
  }
  /** The same for a call that may close files. */
  private freeing<Name extends keyof KernelExports>(
    name: Name,
    ...given: Parameters<KernelExports[Name]>
  ): number | undefined {
    const answer = this.call(name, ...given)
    this.reap()
    return answer
  }
  /**
   * Frees the files that nobody names or has any more. Each step has the lock for itself, because there may be many. The module
   * sees without the lock when there is nothing.
   */
  reap(): void {
    try {
      while (this.whole(() => this.mayReapMore())) {}
    } catch (error) {
      // The call before this is over, and must not fail because its program's stack has no room for more.
      if (!isOutOfStack(error)) throw error
    }
  }
  /** Whether there is more to do after one step. The page may not wait for the lock, so whoever comes here next goes on with it. */
  private mayReapMore(): boolean {
    const answer = this.calls.reap(this.caller(0))
    if (answer !== Answer.BUSY) return answer !== Answer.DONE
    if (!this.around.mutex?.mayPark) return false
    this.around.awaitLock()
    return true
  }
  /** The same for a call that may need the disk. TypeScript waits for that, and then asks again. */
  protected orThere<Name extends keyof KernelExports>(
    name: Name,
    ...given: Parameters<KernelExports[Name]>
  ): number | undefined {
    return orThere(this.locked(name, ...given))
  }
  /**
   * Makes a call for which the disk Worker or the page may have to bring something first. `BLOCK` when `by.waiter` has to wait for that.
   * The same call comes here again then.
   */
  private whenThere(by: Unfinished, call: () => number): number | undefined {
    for (;;) {
      const why = this.brought(by)
      if (why === BLOCK) return BLOCK
      const answer = why === 0 ? call() : why
      if (answer === Answer.NEEDS) this.askDisk(by)
      else if (answer !== Answer.FROM_PAGE) return this.settled(by, answer)
      else if (this.askPage(by) === BLOCK) return BLOCK
    }
  }
  private settled(by: Unfinished, answer: number): number | undefined {
    if (by.hasAskedPage) this.withoutLock("asked_over", this.caller(by.waiter))
    by.hasAskedPage = false
    this.diskOver(by)
    return isForTypescript(answer) ? undefined : answer
  }
  /** Whoever has asked with `by` needs what the disk has brought no more. */
  diskOver(by: Unfinished): void {
    if (by.hasAskedDisk) this.fileOver(by.waiter)
    by.hasAskedDisk = false
  }
  /** Directly after a call that has answered `NEEDS`. `brought` tells how that went. */
  askDisk(by: Unfinished): void {
    const ask = by.waiter === NO_THREAD ? "ask_disk_alone" : "ask_disk"
    // One step of the page makes several calls, and tells itself when it is over.
    by.hasAskedDisk = by.waiter !== NO_THREAD && this.worker !== PAGE_OWNER
    by.what = this.steps[ask](this.callerOf(by), by.asked++)
  }
  /** For what is done for no process, it makes no difference which one that says. */
  private callerOf({ waiter }: Unfinished): number {
    return this.caller(waiter === NO_THREAD ? 0 : waiter)
  }
  /** For what the last call has missed. `BLOCK` until there is an answer. The call itself finds it then. */
  private askPage(by: Unfinished): number {
    const waiter = this.caller(by.waiter)
    by.hasAskedPage = true
    const reply = this.replied(() => this.steps.ask(waiter))
    const answer = this.parks(reply)
    const program = answer === Answer.DONE ? valueOf(reply) : 0
    if (program !== 0) {
      const asked = this.steps.asked_file(waiter)
      by.filling = { row: answerOf(asked), file: valueOf(asked) | 0, program, first: 0 }
    }
    return answer
  }
  /** 0 when there is all that the last try has asked for, `BLOCK`, or why it can't be. */
  brought(by: Unfinished): number {
    const why = by.what === undefined ? 0 : this.fromDisk(by, by.what)
    return why === 0 && by.filling ? this.fillOn(by, by.filling) : why
  }
  private fromDisk(by: Unfinished, what: bigint): number {
    const answer = what < 0n ? Number(what) : this.whetherBrought(by, what)
    if (answer !== BLOCK) by.what = undefined
    if (answer < 0 && answer !== BLOCK) by.filling = undefined
    return answer
  }
  private whetherBrought(by: Unfinished, what: bigint): number {
    const caller = this.callerOf(by)
    if (by.waiter !== NO_THREAD)
      return this.parks(this.replied(() => this.steps.is_brought(caller, what)))
    const answer = this.withoutLock("is_brought_alone", caller, what)!
    if (answer < 0) return answer
    return answer === 0 ? BLOCK : 0
  }
  /**
   * Puts `contents` into a file that waits for them, for no process. `BLOCK` when the disk has to make room first, and then the same
   * call goes on where it was. 0 when the file has them, or waits for them no longer.
   */
  bring(by: Unfinished, contents: Contents): number {
    return this.handing(contents, () => this.brought(by))
  }
  /**
   * One step of that for the page, which may not wait and has a process for its calls. Answers the page where the next step begins,
   * 0 after the last one, `Answer.NEEDS` while the disk makes room, or an errno.
   */
  bringStep(slot: number, filling: Filling, contents: Contents): number {
    const next = this.handing(contents, () => this.fillStep(new Unfinished(slot), filling))
    return next === Answer.NEEDS ? this.askOnce(slot) : next
  }
  /**
   * Asks the disk Worker for what the last call has needed, for one of the page that may not wait. `Answer.NEEDS` until that is there,
   * or why it can't be.
   */
  askOnce(slot: number): number {
    const what = this.steps.ask_disk(this.caller(slot), 0)
    return what < 0n ? Number(what) : Answer.NEEDS
  }
  /** Copies come from there meanwhile, when they are of no program. */
  private handing<T>(contents: Contents, work: () => T): T {
    this.given = contents
    try {
      return work()
    } finally {
      this.given = undefined
    }
  }
  protected given: Contents | undefined
  /** Goes on with the copy. 0 when the file has its contents, or no longer waits for these. */
  private fillOn(by: Unfinished, filling: Filling): number {
    for (;;) {
      const next = this.fillStep(by, filling)
      if (next === Answer.NEEDS) {
        this.askDisk(by)
        const why = this.fromDisk(by, by.what!)
        if (why !== 0) return why
      } else if (next > 0) {
        filling.first = next
        by.asked = 0
      } else {
        by.filling = undefined
        return next
      }
    }
  }
  private fillStep(by: Unfinished, { row, file, program, first }: Filling): number {
    for (;;) {
      const words = [this.callerOf(by), row, file, program, first] as const
      const bytes = this.locked("take_to_fill", ...words)
      const next = bytes <= 0 ? bytes : this.locked("fill", ...words)
      if (first === 0 || next !== -Errno.AGAIN) return next
      // A replacement discarded the earlier pages, even if the file wants these bytes again.
      first = 0
    }
  }
  /** The first number of `reply`. With `BLOCK` its thread waits for what comes with that. */
  private parks(reply: bigint): number {
    const answer = answerOf(reply)
    if (answer === BLOCK) this.around.parkedAt = valueOf(reply) | 0
    return answer
  }
  private replied(call: () => bigint): bigint {
    return this.whole(() => {
      for (;;) {
        const reply = call()
        if (answerOf(reply) !== Answer.BUSY) return reply
        this.around.awaitLock()
      }
    })
  }
  /** `attempt` makes the call once, with all that it needs on the stage. The bytes of a mapped file come and go here as well. */
  private withParts(by: Unfinished, attempt: () => number, write: boolean): number {
    return this.mapped ? this.mapped.through(by, attempt, write) : attempt()
  }
  /** The same for `name` until it has got the lock. For that it waits with nothing in its hands. */
  lockedWithParts(
    _name: keyof KernelExports | keyof InSteps,
    by: Unfinished,
    attempt: () => number,
    write: boolean,
  ): number {
    return this.whole(() => {
      for (;;) {
        const answer = this.withParts(by, attempt, write)
        if (answer !== Answer.BUSY) return answer
        this.around.awaitLock()
      }
    })
  }
  /** Makes a call again until it has got the lock. */
  locked<Name extends keyof KernelExports>(
    name: Name,
    ...given: Parameters<KernelExports[Name]>
  ): number {
    const call: (...given: number[]) => number = this.calls[name]
    return this.whole(() => {
      for (;;) {
        const answer = call(...given)
        if (answer !== Answer.BUSY) return answer
        this.around.awaitLock()
      }
    })
  }
  /** Whoever catches what goes wrong in `work` finds the tables as they were before, and the lock free. */
  whole<T>(work: () => T): T {
    try {
      return work()
    } catch (error) {
      if (error instanceof InvalidCaller) throw error
      this.abandon()
      throw error
    }
  }
  /**
   * Comes after each call that was cut off, as by a full stack: takes back what it left half done, goes on with a process that it was
   * ending, and gives the lock back, for which others may wait. It may run out of stack too. Then the lock stays with this Worker,
   * whose next call repairs it.
   *
   * It throws when the call has found a broken table: this Worker makes no more calls then.
   */
  abandon(): void {
    // Before the lock is given back, because then this Worker does what the page has left for it, and that is a change of its own.
    this.around.handles?.forgetChange()
    this.mapped?.drop()
    // Whose call it was makes no difference.
    this.withoutLock("abandon", this.caller(0), sharedNow())
    this.around.broken?.mustBeWhole()
  }
  /** Makes a call that takes no lock. */
  withoutLock<Name extends keyof WithoutLock>(
    name: Name,
    ...given: Parameters<WithoutLock[Name]>
  ): number | undefined {
    const calls = this.kernel as unknown as WithoutLock
    const call = calls[name] as (...given: readonly (number | bigint)[]) => number | undefined
    return call(...given)
  }
  /** The child's row or a negative errno, or `undefined` when TypeScript has to do it. */
  fork(slot: number): number | undefined {
    return this.call("fork", this.caller(slot), sharedNow())
  }
  /** Whether the process goes on with another program that nobody is there to start, or `undefined` when TypeScript has to do it. */
  end(slot: number, status: number): boolean | undefined {
    // An exception may have ended the program in the middle of a long write.
    this.call("give_pages_back", this.caller(slot))
    const answer = this.freeing("end", this.caller(slot), status, sharedNow())
    return answer === undefined ? undefined : answer !== 0
  }
  /**
   * Looks after the terminals that somebody left a note about. It answers `BUSY` when somebody else has the lock, who does all of
   * this after giving it back.
   */
  protected lookAfterTerminals(): number {
    const answer = this.whole(() => this.calls.look_after(this.caller(0)))
    // Keys can end a program, and with it the last use of a file.
    if (answer !== Answer.BUSY) this.reap()
    return answer
  }

  // Terminals that the page holds. Who types, looks or asks for something needs no lock, but has to look after the notes then.

  /** Answers how many of the bytes there was room for. */
  typeKeys(terminal: number, bytes: Uint8Array): number {
    const { stage } = this
    const count = Math.min(bytes.length, stage.length)
    stage.set(count < bytes.length ? bytes.subarray(0, count) : bytes)
    return this.withoutLock("type_keys", this.caller(0), terminal, count)!
  }
  /** Copies output that nobody has seen yet. Zero says that there is none now. */
  lookAt(terminal: number, into: Uint8Array): number {
    let sum = 0
    while (sum < into.length) {
      const count = this.withoutLock(
        "look_at_terminal",
        this.caller(0),
        terminal,
        into.length - sum,
      )!
      if (count === 0) break
      into.set(this.stage.subarray(0, count), sum)
      sum += count
    }
    return sum
  }
  askSize(terminal: number, rows: number, columns: number): void {
    this.withoutLock("ask_size", terminal, rows, columns)
  }
  askEnd(terminal: number): void {
    this.withoutLock("ask_end", terminal)
  }
  hasLeft(terminal: number): boolean {
    return this.withoutLock("has_left", terminal) !== 0
  }
  /** Its number or a negative errno. One that is `unseen` shows output as it was written, and its input is over from the start. */
  makeTerminal(rows: number, columns: number, owner: number, unseen = false): number {
    return this.ask("make_terminal", this.caller(0), rows, columns, owner, Number(unseen))
  }
  /** A descriptor of `slot` for the side that programs have, or a negative errno. `flags` are those of `PtyFlag`. */
  openSide(slot: number, terminal: number, flags: number): number {
    return this.ask("open_side", this.caller(slot), terminal, flags)
  }
  /**
   * What was printed and not seen, as much as the stage holds. When it is less than that, the terminal is hung up in the same
   * change, and otherwise nobody but `slot` prints until the next call. `undefined` when TypeScript has to do it.
   */
  takeRest(slot: number, terminal: number): Uint8Array<ArrayBuffer> | undefined {
    const count = this.freeing("take_rest", this.caller(slot), terminal)
    return count === undefined ? undefined : this.stage.slice(0, count)
  }

  /** Tells the Worker `gone` to stop, and ends its programs. `undefined` when TypeScript has to do it. */
  condemn(gone: number): true | undefined {
    return this.freeing("condemn", this.caller(0), gone, sharedNow()) === undefined
      ? undefined
      : true
  }
  /** After condemnation, while the page still waits for the Worker to stop. */
  releaseFor(gone: number): void {
    this.withoutLock("release_retired", this.caller(0), gone)
  }
  /** Only for a Worker that has stopped for good. How many words it left half done, or `undefined` when it didn't have the lock. */
  takeOver(gone: number): number | undefined {
    const settled = this.whole(() => this.calls.take_over(this.caller(0), gone))
    return settled === TakenOver.NOT_THEIRS ? undefined : settled
  }
  /** The same once nobody has the lock because of it: others get what it had. What that leaves to be freed is for `reapStep`. */
  bury(gone: number): true {
    return this.do("bury", this.caller(0), gone, sharedNow())
  }
  /** Frees a part of the files that nobody names or has any more. Whether there is more to do. */
  reapStep(): boolean {
    return this.ask("reap", this.caller(0)) !== 0
  }
  revive(gone: number): true | undefined {
    return this.call("revive", this.caller(0), gone) === undefined ? undefined : true
  }
  endDiskWaits(): true | undefined {
    return this.call("end_disk_waits", this.caller(0)) === undefined ? undefined : true
  }
  /** After `takeOver` of the disk Worker: what it was bringing into memory is nobody's, or is all there. */
  loseDisk(): true | undefined {
    return this.call("lose_disk", this.caller(0)) === undefined ? undefined : true
  }
  /** Whether the page has ended the Worker `resting`, because it has had nothing to do since `stamp`. */
  endResting(resting: number, stamp: number): boolean {
    return this.ask("end_resting", this.caller(0), resting, stamp) !== 0
  }
  dismissAll(): true {
    return this.do("dismiss_all", this.caller(0))
  }
  /** `undefined` when TypeScript has to do it. */
  prepareExec(slot: number): true | undefined {
    return this.freeing("prepare_exec", this.caller(slot)) === undefined ? undefined : true
  }
  closeProgram(slot: number): true | undefined {
    return this.freeing("close_program", this.caller(slot)) === undefined ? undefined : true
  }
  /** The call of this thread is over, and its open files are not used any more. */
  releaseFiles(slot: number): true | undefined {
    return this.freeing("let_go", this.caller(slot)) === undefined ? undefined : true
  }
  /** The process loses its locks on ranges of this file, as with a descriptor that it closes. */
  unlockRanges(slot: number, inode: number): true {
    return this.do("unlock_ranges", this.caller(slot), inode)
  }

  /** 0 or a negative errno, or `undefined` when TypeScript has to do it. */
  close(slot: number, fd: number): number | undefined {
    const answer = this.freeing("close", this.caller(slot), fd)
    // Above 0 it says that it has left a file to be freed.
    return answer === undefined ? undefined : Math.min(answer, 0)
  }
  /** The descriptor or a negative errno, `BLOCK`, or `undefined` when TypeScript has to do it. */
  open(
    slot: number,
    path: string,
    { flags, access, follow, fdFlags, mode }: Opens,
    by: Unfinished,
  ): number | undefined {
    const caller = this.caller(slot)
    const opened = this.emptying.get(by)
    if (opened) return this.empty(slot, opened, by)
    if (by.half !== undefined) return this.finishOpen(caller, by, by.half)
    const how = access | (follow ? OpenHow.FOLLOW : 0) | (fdFlags << OpenHow.FD_FLAGS_SHIFT)
    const attempt = (): number =>
      this.calls.open_staged(caller, flags, how, mode, this.stagePath(path))
    const answer = this.whenThere(by, () => this.lockedWithParts("open_staged", by, attempt, true))
    if (answer === undefined || answer < OpenHas.HALF) return answer
    if (answer < OpenHas.TOO_LONG) return this.finishOpen(caller, by, answer - OpenHas.HALF)
    by.asked = 0
    const long: Emptying = { fd: answer - OpenHas.TOO_LONG, resize: undefined }
    this.emptying.set(by, long)
    return this.empty(slot, long, by)
  }
  /** The process has opened a FIFO, and gets a descriptor when somebody has opened the other end. */
  private finishOpen(caller: number, by: Unfinished, half: number): number {
    const waiter = this.caller(by.waiter)
    const reply = this.replied(() => this.steps.finish_open_for(waiter, caller, half))
    const answer = this.parks(reply)
    by.half = answer === BLOCK ? half : undefined
    return answer === Answer.DONE ? valueOf(reply) : answer
  }
  /** 0 or a negative errno, `BLOCK`, or `undefined` when TypeScript has to do it. */
  chdir(slot: number, path: string, by: Unfinished): number | undefined {
    const caller = this.caller(slot)
    const answer = this.whenThere(by, () =>
      this.locked("chdir_staged", caller, this.stagePath(path)),
    )
    this.reap()
    return answer
  }
  /** The page's process works in the root directory, and its programs find that at the first descriptor after the usual three. */
  settleIn(slot: number): number {
    return this.ask("settle_in", this.caller(slot))
  }
  /** A start and all its retries use the same core, even while a handler starts another program. */
  findProgram(slot: number, path: string, by: Unfinished): ProgramFacts | number {
    const caller = this.caller(slot)
    return this.factsAt(
      this.whenThere(by, () => this.locked("find_program", caller, this.stagePath(path))),
    )
  }
  /** A speculative read can wait for disk pages, but never for the lock or a reply from the page. */
  ahead(work: () => number): number {
    const answer = this.whole(work)
    if (answer !== Answer.BUSY) return answer === Answer.FROM_PAGE ? -Errno.NOENT : answer
    // No retry follows to clear the Worker's note that it waited for the lock.
    this.abandon()
    return -Errno.AGAIN
  }
  /** Rust checks the Worker under the lock. Within this Worker a later start or hint can reuse the same handle. */
  private readonly starts = new Map<number, Unfinished>()
  stillOpenBy(handle: number, by: Unfinished): boolean {
    return this.starts.get(handle) === by
  }
  openProgram(slot: number, path: string, by: Unfinished): ProgramFacts | number {
    const ahead = slot === NO_THREAD
    const caller = this.caller(ahead ? HOME : slot)
    const address = this.whenThere(by, () => {
      const bytes = this.stagePath(path)
      if (ahead) return this.ahead(() => this.calls.open_program(caller, bytes, Number(true)))
      return this.locked("open_program", caller, bytes, Number(false))
    })
    const file = this.factsAt(address)
    if (typeof file !== "object") return file
    if (ahead) this.starts.delete(file.handle)
    else this.starts.set(file.handle, by)
    return file
  }
  openedProgram(slot: number, handle: number): ProgramFacts | number {
    if (slot === NO_THREAD)
      return this.factsAt(this.ahead(() => this.calls.opened_program(this.caller(HOME), handle)))
    return this.factsAt(this.call("opened_program", this.caller(slot), handle))
  }
  /** `address` is where the module has put them, or a negative answer. */
  private factsAt(address: number | undefined): ProgramFacts | number {
    if (address === undefined) return -Errno.IO
    if (address < 0) return address
    const { words } = this
    const at = address / WORD_BYTES
    const [size] = new Float64Array(words.buffer, address + PROGRAM.LENGTH * WORD_BYTES, 1)
    const isElsewhere = words[at + PROGRAM.IS_ELSEWHERE] !== 0
    const contents = {
      volume: words[at + PROGRAM.VOLUME]!,
      ino: words[at + PROGRAM.INO]!,
      version: nsAt(words, at + PROGRAM.CONTENTS),
    }
    return {
      ...contents,
      key: keyOf(contents),
      row: words[at + PROGRAM.ROW]!,
      size: size!,
      source: isElsewhere ? words.slice(at + PROGRAM.SOURCE, at + PROGRAM.WORDS) : undefined,
      handle: words[at + PROGRAM.HANDLE]!,
    }
  }
  readProgram(slot: number, handle: number, into: Uint8Array, at: number, by: Unfinished): number {
    const ahead = slot === NO_THREAD
    const caller = this.caller(ahead ? HOME : slot)
    const attempt = (): number => this.calls.read_program(caller, handle, at, into.length)
    const count = this.whenThere(by, () => {
      if (ahead) return this.ahead(() => this.withParts(by, attempt, false))
      return this.lockedWithParts("read_program", by, attempt, false)
    })
    if (count === undefined) return -Errno.IO
    if (count < 0) return count
    into.set(this.stage.subarray(0, count))
    // The next ones are another question.
    by.asked = 0
    return count
  }
  keepProgram(slot: number, handle: number): number {
    return this.call("keep_program", this.caller(slot), handle) ?? -Errno.IO
  }
  forgetProgram(slot: number, handle: number): number {
    const answer = this.freeing("forget_program", this.caller(slot), handle) ?? -Errno.IO
    this.starts.delete(handle)
    return answer
  }
  /** A hint can give up on a read, but its handle must go back. Burial takes over if the Worker stops. */
  async forgetAhead(handle: number, lock: Pick<SharedLock, "again" | "isRetired">): Promise<void> {
    const caller = this.caller(HOME)
    const close = () => this.calls.forget_program(caller, handle)
    const reap = () => this.calls.reap(caller)
    let closed = false
    const finish = (): true | undefined => {
      if (lock.isRetired) return true
      if (!closed && this.ahead(close) === -Errno.AGAIN) return undefined
      // A busy reap must never retry the close. Another start can have the handle by then.
      closed = true
      for (;;) {
        const answer = this.ahead(reap)
        if (answer === Answer.DONE) return true
        if (answer === -Errno.AGAIN) return undefined
      }
    }
    if (!finish()) await lock.again(finish)
  }
  fchdir(slot: number, fd: number): number | undefined {
    return this.freeing("fchdir", this.caller(slot), fd)
  }
  /** The path of the directory in which the process works, or a negative errno. */
  getcwd(slot: number): string | number | undefined {
    const bytes = this.call("getcwd", this.caller(slot))
    return bytes === undefined || bytes < 0 ? bytes : byteString(this.stage, 0, bytes)
  }
  /** The files that `open` is still emptying, for the calls that have to wait meanwhile. */
  private readonly emptying = new WeakMap<Unfinished, Emptying>()
  /** Whether this call has opened its file already, and `open` only goes on with that one. */
  isEmptying(by: Unfinished): boolean {
    return this.emptying.has(by)
  }
  /** Goes on with such a file. Answers the descriptor, `BLOCK`, or why it can't go on, and then nobody has the descriptor. */
  private empty(slot: number, long: Emptying, by: Unfinished): number {
    const caller = this.caller(slot)
    const { fd } = long
    // Above 0 there is more to do.
    const attempt = (): number => {
      if (long.resize) return long.resize.step()
      const reply = this.steps.truncate(caller, fd, 0n, Step.MORE | Step.LATER)
      return answerOf(reply) || valueOf(reply)
    }
    for (;;) {
      const answer =
        this.whenThere(by, () => this.lockedWithParts("truncate", by, attempt, true)) ?? Answer.DONE
      if (answer === BLOCK) return BLOCK
      by.asked = 0
      if (answer > 0) {
        long.resize ??= this.mapped?.resizeOf(caller, fd)
        continue
      }
      const isEmpty = answer === Answer.DONE || long.resize?.hasLength === true
      if (answer < 0) long.resize?.abandon()
      this.emptying.delete(by)
      if (!isEmpty) this.close(slot, fd)
      // The steps have kept the file, also for a child that isn't there yet and makes no call that would let go of it.
      this.releaseFiles(slot)
      return isEmpty ? fd : answer
    }
  }
  /** Puts a path where the module takes it from, and tells how long it is. The module refuses one that has no room there. */
  private stagePath(path: string): number {
    const bytes = Math.min(path.length, AREA.PATH_BYTES)
    for (let i = 0; i < bytes; i++) this.stage[i] = path.charCodeAt(i)
    return path.length
  }
  clearCloseOnExec(slot: number, fd: number): number {
    return this.ask("close_with_exec", this.caller(slot), fd, Number(false))
  }
  /** The new descriptor or a negative errno, or `undefined` when TypeScript has to do it. */
  dup(
    slot: number,
    fd: number,
    target: number,
    exact: boolean,
    closesWithExec: boolean,
  ): number | undefined {
    const how = [Number(exact), Number(closesWithExec)] as const
    return this.freeing("dup", this.caller(slot), fd, target, ...how)
  }

  /** So many pipes at once, or a negative errno and none. */
  pipes(slot: number, count: number, deferred = false): readonly PipePair[] | number {
    const at = this.ask("pipes", this.caller(slot), count, Number(deferred))
    if (at < 0) return at
    return Array.from({ length: count }, (_, index): PipePair => {
      const ends = this.words[at / WORD_BYTES + index]!
      return [ends & PipeEnds.READS, ends >>> PipeEnds.WRITES_SHIFT]
    })
  }

  inputDemand(slot: number, fd: number): number {
    return this.ask("input_demand", this.caller(slot), fd)
  }

  /** A call that is all in Rust. */
  private ask<Name extends keyof KernelExports>(
    name: Name,
    ...given: Parameters<KernelExports[Name]>
  ): number {
    const answer = this.call(name, ...given)
    if (answer === undefined) throw new Error(`the kernel's module does not do this: ${name}`)
    return answer
  }
  /** The same for one that has nothing to say. */
  private do<Name extends keyof KernelExports>(
    name: Name,
    ...given: Parameters<KernelExports[Name]>
  ): true {
    this.ask(name, ...given)
    return true
  }
  /** News for this descriptor of `inotify` wake the page from now on. Answers which watcher that is, or a negative errno. */
  watchForPage(slot: number, fd: number): number {
    return this.ask("watch_for_page", this.caller(slot), fd)
  }
  forgetChild(slot: number): true {
    return this.do("forget_child", this.caller(slot))
  }
  /** The row of a child for `posix_spawn`. Or a negative errno, and then there is no child. */
  spawnChild(slot: number, { beginsSession, group, mask, defaults }: ChildStart): number {
    const how =
      (beginsSession ? SpawnHow.BEGINS_SESSION : 0) |
      (group === undefined ? 0 : SpawnHow.HAS_GROUP) |
      (mask === undefined ? 0 : SpawnHow.HAS_MASK)
    const start: ChildWords = [how, group ?? 0, mask ?? 0, defaults]
    return this.ask("spawn_child", this.caller(slot), sharedNow(), ...start)
  }
  /** Another thread for the process of `slot`. Answers its number or a negative errno. */
  spawnThread(slot: number, program: number, argument: number, version: bigint): number {
    const [low, high] = [Number(BigInt.asIntN(32, version)), Number(version >> 32n)]
    return this.ask("spawn_thread", this.caller(slot), program, argument, low, high, sharedNow())
  }
  holdThreads(slot: number): boolean {
    return this.ask("hold_threads", this.caller(slot)) !== 0
  }
  releaseThreads(slot: number): true {
    return this.do("release_threads", this.caller(slot))
  }
  /** Gives the process to the Worker `to`, or as `JobFor` says. Answers whether it goes. */
  sendJob(slot: number, to: number, job: JobRequest): boolean {
    const goes = jobAnswer(
      this.ask("send_job", this.caller(slot), to, sharedNow(), ...wordsOf(job)),
    )
    // The program before may have been a file that has been deleted since. Here and below.
    this.reap()
    return goes !== 0
  }
  /** The row of a process that this Worker shall go on with, or -1. */
  nextJob(mayQueue: boolean): number {
    return this.ask("next_job", this.caller(0), Number(mayQueue), sharedNow()) - 1
  }
  finishJob(slot: number): true {
    return this.do("finish_job", this.caller(slot))
  }
  addProgram(program: number, kind: Job): true {
    jobAnswer(this.ask("add_program", this.caller(0), program, kind))
    return true
  }
  /** The first of the blocks that hold so many bytes, or -1. */
  reserve(slot: number, bytes: number): number {
    return this.ask("reserve", this.caller(slot), bytes) - 1
  }
  releaseBlocks(first: number, bytes: number): true {
    return this.do("release_blocks", this.caller(0), first, bytes)
  }
  /** The process goes on with another program when all of its threads have left this one, in the Worker `only` or with -1 in any. */
  replace(slot: number, only: number, job: JobRequest, runs: Runs): true {
    jobAnswer(
      this.ask("replace", this.caller(slot), only, ...wordsOf(job), ...this.stageName(runs)),
    )
    this.reap()
    return true
  }
  runs(slot: number, runs: Runs): true {
    return this.do("runs", this.caller(slot), ...this.stageName(runs))
  }
  /** Puts them where the module takes them from, and tells how long the path is and how long the arguments. */
  private stageName({ name, path, args }: Runs): [number, number] {
    const { stage } = this
    const last = name.slice(name.lastIndexOf("/") + 1)
    for (let i = 0; i <= NAME_BYTES; i++)
      stage[i] = i < NAME_BYTES && i < last.length ? last.charCodeAt(i) : 0
    const from = NAME_BYTES + 1
    const pathBytes = Math.min(path.length, AREA.PATH_BYTES)
    for (let i = 0; i < pathBytes; i++) stage[from + i] = path.charCodeAt(i)
    // `/proc` keeps less of them than there is room for here.
    const some = args.subarray(0, stage.length - from - pathBytes)
    stage.set(some, from + pathBytes)
    return [pathBytes, some.length]
  }
  /** The page's own process, or that of a Worker for tests. Answers its row or a negative errno. */
  createHost(uid = 0, gid = 0, mask = FIRST_UMASK): number {
    return this.ask("create_host", this.caller(0), uid, gid, mask, sharedNow())
  }
  /** Collects a child, see `Kernel.wait`. `undefined` when TypeScript has to do it. */
  wait(slot: number, which: number, id: number, how: number): Waited | undefined {
    return this.whole(() => {
      for (;;) {
        const at = this.calls.wait_into(this.caller(slot), which, id, how) / WORD_BYTES
        const [answer, value, status] = [this.words[at]!, this.words[at + 1]!, this.words[at + 2]!]
        if (answer === Answer.NOT_HERE) return undefined
        if (answer === Answer.NEEDS) throw needsDisk("wait_into")
        if (answer !== Answer.BUSY) return { answer, value, status }
        this.around.awaitLock()
      }
    })
  }

  // Signals

  /** The system sends it. Only a page port can end a whole system through its first process. */
  signalProcess(pid: number, signal: number, slot = NONE, stopFirst = false): number {
    const answer = this.ask("signal_process", this.caller(0), pid, signal, slot, Number(stopFirst))
    this.reap()
    return answer
  }
  /** The process of `slot` sends it, see `Calls.kill`. `undefined` when TypeScript has to do it. */
  kill(slot: number, pid: number, signal: number): number | undefined {
    return this.freeing("kill", this.caller(slot), pid, signal)
  }
  /** To one thread of the process of `slot`. */
  tell(slot: number, thread: number, signal: number): number {
    return this.ask("thread_kill", this.caller(slot), thread, signal)
  }
  /** The thread does not wait for a word of its memory any more. Answers whether it had been woken. */
  endWaitAt(slot: number): boolean {
    return this.ask("leave_wait", this.caller(slot)) === WaitResult.Woken
  }
  wakeAgain(slot: number): true {
    return this.do("wake_again", this.caller(slot))
  }
  stoodStill(slot: number): true {
    return this.do("stood_still", this.caller(slot))
  }
  /** Answers false when the thread has to leave, see `Kernel.critical`. */
  critical(slot: number, begins: boolean): boolean {
    return this.ask("critical", this.caller(slot), Number(begins)) !== 0
  }
  holdsBack(slot: number, mask: number): boolean {
    return this.withoutLock("holds_back", this.caller(slot), mask) !== 0
  }
  changeMask(slot: number, how: number, signals: number): true {
    return this.do("set_mask", this.caller(slot), how, signals)
  }
  /** Without `signals` the mask stays. */
  suspend(slot: number, signals: number | undefined): true {
    return this.do("suspend", this.caller(slot), Number(signals !== undefined), signals ?? 0)
  }
  endSuspend(slot: number): true {
    return this.do("end_suspend", this.caller(slot))
  }
  setSuspended(slot: number, isSuspended: number, saved: number): true {
    return this.do("set_suspended", this.caller(slot), isSuspended, saved)
  }
  /** Nothing when no handler is due. */
  claimSignal(slot: number): { signal: number; isFromThread: boolean } | undefined {
    const claimed = this.ask("claim_signal", this.caller(slot)) - 1
    if (claimed < 0) return undefined
    return {
      signal: claimed & Claimed.SIGNAL,
      isFromThread: (claimed & Claimed.FROM_THREAD) !== 0,
    }
  }
  /** Puts the alarm of the process into `old`, and sets it anew if there is a `next`. */
  exchangeAlarm(slot: number, old: AlarmSetting, next?: Readonly<AlarmSetting>): true {
    const [left, every] = [next?.left ?? 0, next?.every ?? 0]
    this.ask("exchange_alarm", this.caller(slot), Number(next !== undefined), left, every)
    const told = this.toldTimes(2)
    old.left = told[0]!
    old.every = told[1]!
    return true
  }
  /** Times that a call has put onto the stage. */
  private toldTimes(count: number): Float64Array {
    return new Float64Array(this.stage.buffer, this.stage.byteOffset, count)
  }
  /** Milliseconds that a thread has run, or with `all` its whole process. */
  runTime(slot: number, all: boolean): number {
    this.ask("run_time", this.caller(slot), Number(all))
    return this.toldTimes(1)[0]!
  }
  /** `undefined` when TypeScript has to do it. */
  ringAlarm(slot: number): true | undefined {
    return this.freeing("ring_alarm", this.caller(slot)) === undefined ? undefined : true
  }
  /** For the system, which may signal everybody. `undefined` when TypeScript has to do it. */
  signalGroup(group: number, signal: number): number | undefined {
    return this.freeing("signal_group", this.caller(0), group, signal)
  }

  // Programs of the page, and the whole system. All answer `undefined` when TypeScript has to do it.

  /** What the program finds is in blocks that `page` has reserved. They are still its own when this answers an errno. */
  startFor(page: number, block: number, bytes: number, how: StartedWith): number | undefined {
    const { uid, gid, terminal, gateway, descriptors, isFirst } = how
    const words = [
      block,
      bytes,
      uid,
      gid,
      terminal,
      gateway,
      ...descriptors,
      Number(isFirst),
    ] as const
    return this.call("start_for", this.caller(page), sharedNow(), ...words)
  }
  endApp(app: number, signal: number): number | undefined {
    return this.freeing("end_app", this.caller(0), app, signal)
  }
  appCount(app: number): number {
    return this.ask("app_count", this.caller(0), app)
  }
  hasBegun(slot: number): true {
    return this.do("has_begun", this.caller(slot))
  }
  beFirst(slot: number): number {
    return this.ask("be_first", this.caller(slot))
  }
  reboot(command: number): number | undefined {
    return this.freeing("reboot", this.caller(0), command)
  }
  forceStop(): number | undefined {
    return this.freeing("force_stop", this.caller(0))
  }
  endEverybody(): number | undefined {
    return this.freeing("end_everybody", this.caller(0))
  }

  // Volumes. `undefined` when TypeScript has to do it.

  /**
   * Mounts an empty volume on a directory: its number or a negative errno. `mode` can have `ModeFlag.NAMES_COMPUTED`, and `pages`
   * is how many its files may fill. With `hasOwnRoom` these don't count for what all files in memory may have together.
   */
  mount(path: string, mode: number, pages: number, hasOwnRoom = false): number | undefined {
    return orThere(this.tryMount(path, mode, pages, hasOwnRoom))
  }
  /** The same with every answer, for whoever asks the disk itself. An empty path is the directory that the page says beside the call. */
  tryMount(path: string, mode: number, pages: number, hasOwnRoom = false): number {
    const bytes = this.stagePath(path)
    return this.locked("mount", this.caller(HOME), mode, pages, hasOwnRoom ? 1 : 0, bytes)
  }
  /** Takes the volume away that is mounted there: 0 or a negative errno. */
  unmount(path: string): number | undefined {
    return orThere(this.tryUnmount(path))
  }
  tryUnmount(path: string): number {
    return this.locked("unmount", this.caller(HOME), this.stagePath(path))
  }
  /** Frees what was in volumes that are gone, one name after the other. */
  sweep(): number | undefined {
    let next: number | undefined = 0
    do next = this.orThere("sweep", this.caller(HOME), next)
    while (next)
    return next
  }

  // What only the page does.

  /** What a file of `/proc` says that the page has open: a copy of all of it, or a negative errno. `handle` is its row in the store. */
  textOf(handle: number): Uint8Array<ArrayBuffer> | number | undefined {
    const bytes = this.orThere("whole_text", this.caller(HOME), handle)
    return bytes === undefined || bytes < 0 ? bytes : this.stage.slice(0, bytes)
  }
  /** Answers a thread's question with 0 or a negative errno, and wakes it. False when that question isn't in its row. */
  answerQuestion(slot: number, number: number, errno: number): boolean {
    return this.withoutLock("answer", this.caller(slot), number, errno) === 1
  }

  // Sockets of the page. Each answers a negative errno when it can't.

  /**
   * Connects to the listener with the number `server`, and to no other that has its port. `WOULD_BLOCK` when too many wait there
   * already. Then the process is woken, and makes the call again.
   */
  dial(slot: number, fd: number, address: Uint8Array, server: number): number | undefined {
    this.stage.set(address)
    return this.call("dial", this.caller(slot), fd, address.length, server)
  }
  /** `fd` takes the connections to other computers from now on, of every process that has the number which this answers. */
  openGateway(slot: number, fd: number): number {
    return this.ask("open_gateway", this.caller(slot), fd)
  }
  /** The connection that a gateway has accepted as `fd` is made, or `errno` says why not. */
  settle(slot: number, fd: number, errno: number): number {
    return this.ask("settle", this.caller(slot), fd, errno)
  }
  /** Makes a file for a Unix socket, in the directory that the page has said beside the call, and gives the socket its name. */
  bindToFile(slot: number, fd: number, { name, uid, gid }: SocketName): Bound {
    const { stage, words } = this
    for (let i = 0; i < name.length; i++) stage[i] = name.charCodeAt(i)
    const answer = this.locked("bind_to_file", this.caller(slot), fd, name.length, uid, gid)
    return { answer, inode: answer === 0 ? words[stage.byteOffset / WORD_BYTES]! : 0 }
  }
  lookAtSocket(slot: number, fd: number): SocketLook | number {
    const errno = this.ask("look_at_socket", this.caller(slot), fd)
    if (errno !== 0) return errno
    const { stage, words } = this
    const word = (at: number): number => words[stage.byteOffset / WORD_BYTES + at]!
    const host = SocketFacts.HOST * WORD_BYTES
    return {
      number: word(SocketFacts.NUMBER),
      shut: word(SocketFacts.SHUT),
      isGone: word(SocketFacts.IS_GONE) !== 0,
      pid: word(SocketFacts.PID),
      uid: word(SocketFacts.UID),
      gid: word(SocketFacts.GID),
      gateway: word(SocketFacts.GATEWAY),
      image: word(SocketFacts.IMAGE),
      port: word(SocketFacts.PORT),
      host: stage.slice(host, host + word(SocketFacts.HOST_BYTES)),
    }
  }

  // What a Worker says about itself, and what the page tells it. None of these takes the lock.

  beReady(): true {
    this.withoutLock("be_ready", this.caller(0))
    return true
  }
  setIdle(isIdle: boolean): true {
    this.withoutLock("set_idle", this.caller(0), Number(isIdle))
    return true
  }
  setLoad(processes: number): true {
    this.withoutLock("set_load", this.caller(0), processes)
    return true
  }
  setActive(processes: number): true {
    this.withoutLock("set_active", this.caller(0), processes)
    return true
  }
  setSpare(isNeeded: boolean): true {
    this.withoutLock("set_spare", this.caller(0), Number(isNeeded))
    return true
  }
  setRunning(slot: number, runs: boolean): true {
    this.withoutLock("set_running", this.caller(slot), Number(runs))
    return true
  }
  /** See `Kernel.ran`. The Worker has run for `workerMs` in all. */
  ran(slot: number, workerMs: number, units: number, pages: number): true {
    this.withoutLock("ran", this.caller(slot), workerMs, units, pages)
    return true
  }
  fallsAsleep(slot: number, seen: number): true {
    this.withoutLock("falls_asleep", this.caller(slot), seen)
    return true
  }
  wakesUp(slot: number): true {
    this.withoutLock("wakes_up", this.caller(slot))
    return true
  }
  /** Of this thread. It sleeps only while that is as it was before it looked. */
  wakeWord(slot: number): number {
    return Atomics.load(this.words, PROC_BASE + slot * P.WORDS + P.Wake)
  }
  wakeProcess(slot: number): true {
    this.withoutLock("wake_thread", this.caller(slot))
    return true
  }
  /** The next process here behind `behind` that another Worker has woken, or `NONE`. */
  takeWoken(behind: number): number {
    return this.withoutLock("take_woken", this.caller(0), behind)!
  }
  demandWorker(): true {
    this.withoutLock("demand_worker")
    return true
  }
  setRoom(workers: number): true {
    this.withoutLock("set_room", workers)
    return true
  }
  allow(worker: number, birth: number): true {
    this.withoutLock("allow", worker, birth)
    return true
  }

  // Memories of programs. The first six take no lock.

  countMemory(pages: number): number | undefined {
    return this.withoutLock("count_memory", this.caller(0), pages)
  }
  countMemories(change: number): number | undefined {
    return this.withoutLock("count_memories", this.caller(0), change)
  }
  limitMemories(pages: number): void {
    this.withoutLock("limit_memories", pages)
  }
  reserveMemory(pages: number, most: number): boolean {
    return this.withoutLock("reserve_memory", this.caller(0), pages, most) !== 0
  }
  setMemoryPages(memory: number, pages: number): true {
    this.withoutLock("set_memory_pages", memory, pages)
    return true
  }
  /** Whether it was as large as `from`, and is as large as `to` now. */
  growMemory(memory: number, from: number, to: number): boolean {
    return this.withoutLock("grow_memory", memory, from, to) !== 0
  }
  /** How often that has been asked. */
  starve(isExhausted: boolean): number | undefined {
    return this.withoutLock("starve", this.caller(0), Number(isExhausted))
  }
  releaseMemory(slot: number): true {
    return this.do("release_memory", this.caller(slot))
  }
  /** Whether there was room for what the process needs. */
  keepMemory(slot: number, needs: MemoryNeeds, { shared, all }: MemoryRoom): boolean {
    const { useful, preferred, pages, most, spare, tables } = needs
    const caller = this.caller(slot)
    const given = [caller, useful, preferred, pages, most, spare, tables, shared, all] as const
    return this.ask("keep_memory", ...given) !== 0
  }
  madeMemory(slot: number, pages: number): true {
    return this.do("made_memory", this.caller(slot), pages)
  }
  useMemory(slot: number): true {
    return this.do("use_memory", this.caller(slot))
  }
  giveUpMemory(slot: number): true {
    return this.do("give_up_memory", this.caller(slot))
  }
  passKept(from: number, to: number): true {
    return this.do("pass_kept", this.caller(from), to)
  }
  /** Whether there was room for it. */
  countGrowth(memory: number, delta: number, limits: MemoryLimits): boolean {
    const { shared, pages, small, spare } = limits
    return (
      this.ask("count_growth", this.caller(0), memory, delta, shared, pages, small, spare) !== 0
    )
  }
  undoGrowth(memory: number, delta: number): true {
    return this.do("undo_growth", this.caller(0), memory, delta)
  }
  learnMemory(memory: number): true {
    return this.do("learn_memory", this.caller(0), memory)
  }
  passMemory(from: number, to: number): true {
    return this.do("pass_memory", this.caller(from), to)
  }
}
