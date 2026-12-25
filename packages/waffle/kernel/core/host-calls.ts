/** The calls of the module that a Worker makes by itself, and not for a call of a program. */
import type { AlarmSetting } from "../core-ts/combined/kernel/alarms.ts"
import type { ChildStart, JobRequest, Kernel } from "../core-ts/combined/kernel/kernel.ts"
import { WaitResult } from "../core-ts/combined/kernel/kernel.ts"
import { type Job, PIPE_BUF } from "../core-ts/combined/kernel/layout.ts"
import { sharedNow } from "../../store/clock.ts"
import { NAME_BYTES, type Runs } from "../core-ts/late/commands.ts"
import { AREA } from "./area.ts"
import {
  Answer,
  Caller,
  Claimed,
  OpenHow,
  PipeEnds,
  SocketFacts,
  SpawnHow,
  Step,
  TakenOver,
} from "./shared-numbers.ts"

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
/** With whom and with what a program of the page begins. `NONE` stands for no terminal, and for a descriptor that is closed. */
export interface StartedWith {
  readonly uid: number
  readonly gid: number
  readonly terminal: number
  readonly descriptors: readonly [number, number, number]
  /** It is process number 1 of its system. */
  readonly isFirst: boolean
}
/** Block, bytes, user, group, terminal, the three descriptors and whether it is the first one. */
type StartWords = readonly [number, number, number, number, number, number, number, number, number]
/** Bits of `SpawnHow`, the group, the mask and the signals without a handler. */
type ChildWords = readonly [number, number, number, number]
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
  /** Where a connection to another computer goes. */
  readonly port: number
  readonly host: Uint8Array
}
/** What the module offers to the Worker around it. */
export interface KernelExports {
  fork(caller: number, now: number): number
  spawn_child(caller: number, now: number, ...start: ChildWords): number
  end(caller: number, status: number, now: number): number
  forget_child(caller: number): number
  spawn_thread(caller: number, program: number, argument: number, now: number): number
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
  dup(caller: number, fd: number, target: number, exact: number, closesWithExec: number): number
  pipes(caller: number, count: number): number
  open_staged(caller: number, flags: number, how: number, mode: number, bytes: number): number
  replace(caller: number, only: number, ...more: [...JobWords, number, number]): number
  runs(caller: number, pathBytes: number, argumentBytes: number): number
  release_memory(caller: number): number
  take_memory(caller: number, preferred: number): number
  add_memory(caller: number, maximum: number): number
  learn_memory(caller: number, memory: number): number
  pass_memory(caller: number, to: number): number
  create_host(caller: number, uid: number, gid: number, now: number): number
  wait_into(caller: number, which: number, id: number, how: number): number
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
  signal_group(caller: number, group: number, signal: number): number
  alarm_into(caller: number, changes: number, left: number, every: number): number
  ring_alarm(caller: number): number
  start_for(caller: number, now: number, ...how: StartWords): number
  end_app(caller: number, app: number, signal: number): number
  app_count(caller: number, app: number): number
  has_begun(caller: number): number
  be_first(caller: number): number
  reboot(caller: number, command: number): number
  force_stop(caller: number): number
  end_everybody(caller: number): number
  condemn(caller: number, gone: number, now: number): number
  take_over(caller: number, gone: number): number
  bury(caller: number, gone: number, now: number): number
  revive(caller: number, gone: number): number
  end_disk_waits(caller: number): number
  end_resting(caller: number, worker: number, stamp: number): number
  dismiss_all(caller: number): number
  dial(caller: number, fd: number, bytes: number, server: number): number
  open_gateway(caller: number, fd: number): number
  settle(caller: number, fd: number, errno: number): number
  bind_to_file(caller: number, fd: number, inode: number, bytes: number): number
  look_at_socket(caller: number, fd: number): number
}
/**
 * One step of a call that moves bytes, which go over the stage. `how` has the bits of `Step`. In its upper half the answer is as
 * that of any call, and in the lower one it says how many bytes the step has moved.
 */
interface Steps {
  read(caller: number, fd: number, bytes: number, how: number): bigint
  write(caller: number, fd: number, place: number, bytes: number, how: number): bigint
}
/** The `place` of a write that has none of its own. */
const NO_PLACE = -1
/** These need no lock, so they always do what they are asked for. */
export interface WithoutLock {
  count_memory(caller: number, pages: number): number
  reserve_memory(caller: number, pages: number, most: number): number
  set_memory_pages(memory: number, pages: number): undefined
  grow_memory(memory: number, from: number, to: number): number
  begin_starving(caller: number): undefined
  end_starving(caller: number): undefined
  be_ready(caller: number): undefined
  set_idle(caller: number, isIdle: number): undefined
  set_load(caller: number, processes: number): undefined
  set_active(caller: number, processes: number): undefined
  set_spare(caller: number, isNeeded: number): undefined
  set_running(caller: number, runs: number): undefined
  demand_worker(): undefined
  set_room(workers: number): undefined
  allow(worker: number, birth: number): undefined
}

/** All of them take the lock by themselves, so nobody calls one who has it already. */
export abstract class HostCalls {
  abstract readonly kernel: WebAssembly.Exports
  abstract readonly worker: number
  /** The memory with the tables. */
  protected abstract readonly words: Int32Array
  /** Where this Worker's calls put bytes on their way between a program and the tables. */
  protected abstract readonly stage: Uint8Array
  protected abstract readonly around: {
    /** Waits until the lock is free. Whoever calls it takes the lock by itself then. */
    awaitLock(): void
  }

  /** What a step has answered: how many bytes, and above that the answer. */
  private readonly said = new BigInt64Array(1)
  private readonly saidWords = new Int32Array(this.said.buffer)

  private get calls(): KernelExports {
    return this.kernel as unknown as KernelExports
  }
  caller(slot: number): number {
    return slot | (this.worker << Caller.SLOT_BITS)
  }
  /** Makes a call again until it has got the lock. `undefined` when TypeScript has to do it, with nothing changed. */
  protected call<Name extends keyof KernelExports>(
    name: Name,
    ...given: Parameters<KernelExports[Name]>
  ): number | undefined {
    const call: (...given: number[]) => number = this.calls[name]
    for (;;) {
      const answer = call(...given)
      if (answer === Answer.NOT_HERE) return undefined
      if (answer !== Answer.BUSY) return answer
      this.around.awaitLock()
    }
  }
  /** Makes a call that takes no lock. */
  protected withoutLock<Name extends keyof WithoutLock>(
    name: Name,
    ...given: Parameters<WithoutLock[Name]>
  ): number | undefined {
    const calls = this.kernel as unknown as WithoutLock
    const call: (...given: number[]) => number | undefined = calls[name]
    return call(...given)
  }
  /** The child's row or a negative errno, or `undefined` when TypeScript has to do it. */
  fork(slot: number): number | undefined {
    return this.call("fork", this.caller(slot), sharedNow())
  }
  /** Whether the process goes on with another program that nobody is there to start, or `undefined` when TypeScript has to do it. */
  end(slot: number, status: number): boolean | undefined {
    const answer = this.call("end", this.caller(slot), status, sharedNow())
    return answer === undefined ? undefined : answer !== 0
  }
  /** Tells the Worker `gone` to stop, and ends its programs. `undefined` when TypeScript has to do it. */
  condemn(gone: number): true | undefined {
    return this.call("condemn", this.caller(0), gone, sharedNow()) === undefined ? undefined : true
  }
  /** Only for a Worker that has stopped for good. How many words it left half done, or `undefined` when it didn't have the lock. */
  takeOver(gone: number): number | undefined {
    const settled = this.calls.take_over(this.caller(0), gone)
    return settled === TakenOver.NOT_THEIRS ? undefined : settled
  }
  /** The same once nobody has the lock because of it: others get what it had. `undefined` when TypeScript has to do it. */
  bury(gone: number): true | undefined {
    return this.call("bury", this.caller(0), gone, sharedNow()) === undefined ? undefined : true
  }
  revive(gone: number): true | undefined {
    return this.call("revive", this.caller(0), gone) === undefined ? undefined : true
  }
  endDiskWaits(): true | undefined {
    return this.call("end_disk_waits", this.caller(0)) === undefined ? undefined : true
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
    return this.call("prepare_exec", this.caller(slot)) === undefined ? undefined : true
  }
  closeProgram(slot: number): true | undefined {
    return this.call("close_program", this.caller(slot)) === undefined ? undefined : true
  }
  /** The call of this thread is over, and its open files are not used any more. */
  releaseFiles(slot: number): true | undefined {
    return this.call("let_go", this.caller(slot)) === undefined ? undefined : true
  }
  /** The process loses its locks on ranges of this file, as with a descriptor that it closes. */
  unlockRanges(slot: number, inode: number): true {
    return this.do("unlock_ranges", this.caller(slot), inode)
  }

  /** 0 or a negative errno, or `undefined` when TypeScript has to do it. */
  close(slot: number, fd: number): number | undefined {
    return this.call("close", this.caller(slot), fd)
  }
  /** The descriptor or a negative errno, or `undefined` when TypeScript has to do it. */
  open(
    slot: number,
    path: string,
    { flags, access, follow, fdFlags, mode }: Opens,
  ): number | undefined {
    // Nobody here could wait until somebody opens the other end of a FIFO.
    const whole = OpenHow.WHOLE | (follow ? OpenHow.FOLLOW : 0)
    const how = access | whole | (fdFlags << OpenHow.FD_FLAGS_SHIFT)
    return this.call("open_staged", this.caller(slot), flags, how, mode, this.stagePath(path))
  }
  /** Puts a path where the module takes it from, and tells how long it is. The module refuses one that has no room there. */
  private stagePath(path: string): number {
    const bytes = Math.min(path.length, AREA.PATH_BYTES)
    for (let i = 0; i < bytes; i++) this.stage[i] = path.charCodeAt(i)
    return path.length
  }
  /** The new descriptor or a negative errno, or `undefined` when TypeScript has to do it. */
  dup(...[slot, fd, target, exact, closesWithExec]: Parameters<Kernel["dup"]>): number | undefined {
    const how = [Number(exact), Number(closesWithExec)] as const
    return this.call("dup", this.caller(slot), fd, target, ...how)
  }

  /** So many pipes at once, or a negative errno and none. */
  pipes(slot: number, count: number): readonly PipePair[] | number {
    const at = this.ask("pipes", this.caller(slot), count)
    if (at < 0) return at
    return Array.from({ length: count }, (_, index): PipePair => {
      const ends = this.words[at / WORD_BYTES + index]!
      return [ends & PipeEnds.READS, ends >>> PipeEnds.WRITES_SHIFT]
    })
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
  spawnThread(slot: number, program: number, argument: number): number {
    return this.ask("spawn_thread", this.caller(slot), program, argument, sharedNow())
  }
  holdThreads(slot: number): boolean {
    return this.ask("hold_threads", this.caller(slot)) !== 0
  }
  releaseThreads(slot: number): true {
    return this.do("release_threads", this.caller(slot))
  }
  /** Gives the process to the Worker `to`, or as `JobFor` says. Answers whether it goes. */
  sendJob(slot: number, to: number, job: JobRequest): boolean {
    return this.ask("send_job", this.caller(slot), to, sharedNow(), ...wordsOf(job)) !== 0
  }
  /** The row of a process that this Worker shall go on with, or -1. */
  nextJob(mayQueue: boolean): number {
    return this.ask("next_job", this.caller(0), Number(mayQueue), sharedNow()) - 1
  }
  finishJob(slot: number): true {
    return this.do("finish_job", this.caller(slot))
  }
  addProgram(program: number, kind: Job): true {
    return this.do("add_program", this.caller(0), program, kind)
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
    return this.do("replace", this.caller(slot), only, ...wordsOf(job), ...this.stageName(runs))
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
  createHost(uid = 0, gid = 0): number {
    return this.ask("create_host", this.caller(0), uid, gid, sharedNow())
  }
  /** Collects a child, see `Kernel.wait`. `undefined` when TypeScript has to do it. */
  wait(slot: number, which: number, id: number, how: number): Waited | undefined {
    for (;;) {
      const at = this.calls.wait_into(this.caller(slot), which, id, how) / WORD_BYTES
      const [answer, value, status] = [this.words[at]!, this.words[at + 1]!, this.words[at + 2]!]
      if (answer === Answer.NOT_HERE) return undefined
      if (answer !== Answer.BUSY) return { answer, value, status }
      this.around.awaitLock()
    }
  }

  // Signals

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
    const at = this.ask("alarm_into", this.caller(slot), Number(next !== undefined), left, every)
    const told = new Float64Array(this.words.buffer, at, 2)
    old.left = told[0]!
    old.every = told[1]!
    return true
  }
  /** `undefined` when TypeScript has to do it. */
  ringAlarm(slot: number): true | undefined {
    return this.call("ring_alarm", this.caller(slot)) === undefined ? undefined : true
  }
  /** For the system, which may signal everybody. `undefined` when TypeScript has to do it. */
  signalGroup(group: number, signal: number): number | undefined {
    return this.call("signal_group", this.caller(0), group, signal)
  }

  // Programs of the page, and the whole system. All answer `undefined` when TypeScript has to do it.

  /** What the program finds is in blocks that `page` has reserved. They are still its own when this answers an errno. */
  startFor(page: number, block: number, bytes: number, how: StartedWith): number | undefined {
    const { uid, gid, terminal, descriptors, isFirst } = how
    const words = [block, bytes, uid, gid, terminal, ...descriptors, Number(isFirst)] as const
    return this.call("start_for", this.caller(page), sharedNow(), ...words)
  }
  endApp(app: number, signal: number): number | undefined {
    return this.call("end_app", this.caller(0), app, signal)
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
    return this.call("reboot", this.caller(0), command)
  }
  forceStop(): number | undefined {
    return this.call("force_stop", this.caller(0))
  }
  endEverybody(): number | undefined {
    return this.call("end_everybody", this.caller(0))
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
  /** Gives a Unix socket the name of a file, which has the number of the socket already. */
  bindToFile(slot: number, fd: number, name: Uint8Array, inode: number): number {
    this.stage.set(name)
    return this.ask("bind_to_file", this.caller(slot), fd, inode, name.length)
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
      port: word(SocketFacts.PORT),
      host: stage.slice(host, host + word(SocketFacts.HOST_BYTES)),
    }
  }

  // The bytes of the page's sockets and pipes. All steps of a call come without a pause, so its descriptor stays the same meanwhile
  // and nobody has to keep the open file. Each answers how many bytes it has moved, or a negative errno.

  /** Reads what is there into `into`, from `at` on. It never waits. After the first step, 0 says only that there is no more now. */
  readStep(slot: number, fd: number, into: Uint8Array, at: number): number | undefined {
    const how = Step.LATE | (at > 0 ? Step.LATER : 0)
    const came = this.step("read", this.caller(slot), fd, into.length - at, how)
    if (came !== undefined && came > 0) into.set(this.stage.subarray(0, came), at)
    return came
  }
  /**
   * Writes what `from` has from `at` on, as much as there is room for. `BLOCK` when there is none. Then the process is woken once
   * there is some. When the other side of a connection is closed, all that is left goes with one step, to nobody.
   */
  writeStep(slot: number, fd: number, from: Uint8Array, at: number): number | undefined {
    const { stage } = this
    const left = from.length - at
    // The page can have sent the buffer away. Then nothing is left of it, and `subarray` would throw.
    if (left > 0) stage.set(from.subarray(at, at + stage.length))
    const how = (from.length > PIPE_BUF ? 0 : Step.WHOLE) | (at > 0 ? Step.LATER : 0)
    return this.step("write", this.caller(slot), fd, NO_PLACE, left, how)
  }
  private step<Name extends keyof Steps>(
    name: Name,
    ...given: Parameters<Steps[Name]>
  ): number | undefined {
    const call: (...given: number[]) => bigint = (this.kernel as unknown as Steps)[name]
    const { said, saidWords } = this
    for (;;) {
      said[0] = call(...given)
      const [count, answer] = [saidWords[0]!, saidWords[1]!]
      if (answer === Answer.DONE) return count
      if (answer === Answer.NOT_HERE) return undefined
      if (answer !== Answer.BUSY) return answer
      this.around.awaitLock()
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
  beginStarving(): true {
    this.withoutLock("begin_starving", this.caller(0))
    return true
  }
  endStarving(): true {
    this.withoutLock("end_starving", this.caller(0))
    return true
  }
  releaseMemory(slot: number): true {
    return this.do("release_memory", this.caller(slot))
  }
  /** A free memory of those that this Worker has, if possible one with its bit in `preferred`, or -1. */
  takeMemory(slot: number, preferred: number): number {
    return this.ask("take_memory", this.caller(slot), preferred) - 1
  }
  /** The number of a memory that this Worker has made for the process, or -1 when there are too many. */
  addMemory(slot: number, maximum: number): number {
    return this.ask("add_memory", this.caller(slot), maximum) - 1
  }
  learnMemory(memory: number): true {
    return this.do("learn_memory", this.caller(0), memory)
  }
  passMemory(from: number, to: number): true {
    return this.do("pass_memory", this.caller(from), to)
  }
}
