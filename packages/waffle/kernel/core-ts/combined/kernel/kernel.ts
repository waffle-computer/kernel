// The kernel's tables and the operations on them. Every Worker runs this code on the same shared
// words. One lock guards all of it, and the file store too. Every change to a live word is first noted in the
// undo log, so a Worker that dies or throws halfway leaves enough behind to undo its update.
import { AT_CWD } from "../../abi/calls.ts"
import { sharedNow } from "../../../../store/clock.ts"
import { nsAt, putNs } from "../../../../store/time.ts"
import { Head, UNDO_PAIRS } from "../../files/src/shared/layout.ts"
import { SharedLock, type UnderLock } from "../../files/src/shared/lock.ts"
import { settle } from "../../files/src/shared/undo.ts"
import { Commands } from "../../late/commands.ts"
import { modules } from "../modules.ts"
import { passAlarmOn } from "./alarms.ts"
import { appOf, auditApps, joinApp, leaveApp } from "./apps.ts"
import { CONTINUED, SENT, stoppedBy } from "./child-status.ts"
import { afterEnd, beFirst, endEverybody, forceStop, heirOf, isSpared, reboot, signalEverybody } from "./first.ts"
import { leaveGroups, release, resume, STOPS, setpgid, setsid, signalGroup, standsStill, stop } from "./jobs.ts"
import {
  Access,
  asleepAt,
  BLOCK_BASE,
  BLOCK_BYTES,
  ChildNews,
  descriptorsIn,
  Doing,
  Errno,
  exited,
  F,
  FD_CLOEXEC,
  FD_FILE,
  FD_PREOPEN,
  FILE_ACCESS,
  FILE_BASE,
  FIRST_PID,
  FIRST_UMASK,
  FILE_FLAGS,
  FILE_PATH_ONLY,
  FileKind,
  FIRST_ADDED_KIND,
  Futex,
  G,
  I,
  isStored,
  Kept,
  Job,
  KEPT_BLOCKS,
  KNOWN_BASE,
  KNOWN_WORDS,
  Knows,
  LANES,
  LEAVING,
  M,
  MAIN_THREAD,
  MASK_WORDS,
  MAX_FDS,
  MAX_FILES,
  PAGE_OWNER,
  MAX_MEMORIES,
  MOST_PIPES,
  MOST_PROCS,
  MAX_SIGNAL,
  LAST_PID,
  MAX_TERMINALS,
  MAX_THREADS,
  MAX_WORKERS,
  MEMORY_BASE,
  MemoryState,
  NO_BIRTH,
  NONE,
  P,
  PIPE_BASE,
  PIPE_BUF,
  PROC_BASE,
  ProcState,
  PROGRAM_WORDS,
  QUEUE_BASE,
  ROOT_UID,
  Signal,
  signalIn,
  signaled,
  SMALL_PIPE_BYTES,
  T,
  TERMINAL_BASE,
  TERMIOS_WORDS,
  TEXT_TAG,
  THREAD_OVER,
  W,
  WORKER_BASE,
  WorkerState,
  WOULD_BLOCK,
  WORD_BYTES,
} from "./layout.ts"
import { beganIn, type KernelLayout } from "./memory.ts"
import { tellOfLife } from "./process-files.ts"
import { Life } from "../../terminals/kernel/rows.ts"
import type { HostCalls, PipePair } from "../../../core/host-calls.ts"
import { LongTime, longTime, stepsOf, TIME_UNITS } from "../../../core/long-times.ts"
import { Answer, JobFor, WaitHow } from "../../../core/shared-numbers.ts"
import type { Runs } from "../../late/commands.ts"
import { ring } from "../../threads/lane/layout.ts"

const WORD_BITS = 32
/** Block tags: 0 is free, then one per process, one per pipe, one per Worker that may still write. */
const PIPE_TAG = MOST_PROCS + 1
const QUARANTINE_TAG = PIPE_TAG + MOST_PIPES
/** For blocks of modules beside the kernel, which check them themselves. */
export const MODULE_TAG = QUARANTINE_TAG + MAX_WORKERS
/** Blocks from `first` up to `end`. */
interface Run { readonly first: number; readonly end: number }
const NOTHING: Run = { first: 0, end: 0 }
const NONBLOCK = 4
/** What a Worker has to know about a program for a job of `kind`. */
function knowledgeFor(kind: Job): Knows {
  if (kind === Job.Resume) return Knows.Forks
  return kind === Job.ResumeWhole ? Knows.AllForks : Knows.Start
}
/** More than all shared memories can have, so it is no limit. */
const MOST_LIMIT = 0x7ffffffe
/** The word with the bit of `module`, which is the number of a program in the image. */
const knownAt = (worker: number, module: number, kind: Job): number => KNOWN_BASE + worker * KNOWN_WORDS + knowledgeFor(kind) * PROGRAM_WORDS + (module >>> 5)
/** A process in the queue goes to a busy Worker after this time when no other Worker is on its way. The page may be too busy to start one. */
const PATIENCE_MS = 100
/** So long it waits for one that is. Most browsers need less, but a start can also fail without a word. */
const START_PATIENCE_MS = 1000
const lowest = (mask: number) => 31 - Math.clz32(mask & -mask)
/** Calls `on` with the number of each bit of `mask`, the lowest first, counted from `base`. */
function eachOf(mask: number, base: number, on: (index: number) => void): void {
  for (let left = mask; left !== 0; left &= left - 1) on(base + lowest(left))
}
const rowOf = (slot: number) => PROC_BASE + slot * P.WORDS
/** The byte beside the word of one of its times. */
const byteOf = (slot: number, which: LongTime): number => (rowOf(slot) + P.LongTimes) * WORD_BYTES + which

const bitOf = (signal: number) => 1 << signal
const hasBit = (mask: number, number: number): boolean => (mask & (1 << number)) !== 0
/** Milliseconds for all agents of the page. Only differences mean something, and it wraps around. */
const clock = (): number => sharedNow() | 0
const UNCATCHABLE = bitOf(Signal.KILL) | bitOf(Signal.STOP)
/** Nobody hears of it, because its parent has forgotten that child. */
const NEVER_BEGAN = 127
/** Signals without effect unless handled. */
const DISCARDED = [Signal.CHLD, Signal.CONT, Signal.URG, Signal.WINCH, Signal.CANCEL]
  .reduce((mask, signal) => mask | bitOf(signal), 0)
/** Mistakes of the program itself. */
const FAULTS = [Signal.ILL, Signal.TRAP, Signal.BUS, Signal.FPE, Signal.SEGV, Signal.SYS]
  .reduce((mask, signal) => mask | bitOf(signal), 0)
/** Of several signals that would end a process, the one it takes first, as on Linux. */
const takenFirst = (mask: number) => lowest(mask & bitOf(Signal.KILL) || mask & FAULTS || mask)
export enum MaskChange {
  Block = 0,
  Unblock = 1,
  Set = 2,
}
export enum Disposition {
  Default = 0,
  Ignore = 1,
  Handle = 2,
}
/** What `wait` tells about them. */
export enum WaitEvent {
  Ended = 1,
  Stopped = 2,
  Continued = 4,
}
/** Which children `wait` looks at. */
export enum WaitFor {
  Any = 0,
  Pid = 1,
  Group = 2,
}
/** `poll` bits. */
export enum Ready {
  In = 1,
  Out = 4,
  Err = 8,
  Hup = 16,
  Invalid = 32,
  /** The other side sends no more. Only those who ask with `WANT_END` are told. */
  End = 0x2000,
}
export interface PollRequest {
  readonly fd: number
  readonly want: number
  revents: number
}

/** What a wait for a word of a program's memory answers, with the numbers that Wasm has for it. */
export enum WaitResult {
  Woken = 0,
  Changed = 1,
  Late = 2,
}
/** A mask that lets nothing through. */
const ALL_SIGNALS = -1

export class Condemned extends Error {}
/** What the file store does inside a change of the kernel. The lock is held. */
export interface Handles {
  /** The last descriptor of an open file is gone, and its handle goes in the same change. */
  release(handle: number): void
  /** The file behind a handle. */
  inodeOf(handle: number): number
  /** The change is made. Free what nothing names or holds any more, up to a step. The lock stays. */
  settle(): void
  /** There is more to free, for `reap` after the lock was given back. */
  readonly mayReap: boolean
  /** Free it in steps that take the lock one by one. */
  reap(): void
  /** The same for a page, which may not sleep. */
  reapLater(): Promise<void>
  /** Files that this Worker had open for itself, as for a script that it was about to start. */
  orphansOf(worker: number): readonly number[]
  close(handle: number): number
  /** Frees some of the pages that a lost Worker had taken for a long write. True while there are more. */
  freeHeld(worker: number): boolean
  /** Undo or finish what the holder of the lock left half done, in any table. Returns how many words, or minus those of a finished change. */
  mend(): number
  /** The core in Rust undoes or finishes such a change of this Worker next. What is noted here about it goes. */
  forgetChange(): void
}
/** A kind of open file that a module beside the kernel looks after. The lock is held in all of these. */
export interface FileType {
  /** `poll` bits that hold now, of those that `want` asks for, and the ones that are always told. */
  readiness(file: number, want: number, slot: number): number
  /** Calls `on` with every list that is woken when `readiness` may have changed. */
  watch(file: number, want: number, on: (list: number) => void): void
  /** The last descriptor is closed. */
  closed(file: number): void
  /** For kinds that have a name in the file store: the handle there. The kernel gives it back when the file is closed. */
  handleOf?(file: number): number
  /** For kinds whose files are not in the store, but can have locks: a number that all who have this file open get, and nobody else. */
  inodeOf?(file: number): number
  /** Nobody has this file any more, but its row is not free: a Worker is about to tell the host, see `tell_later` in `ground/src/lock.rs`. */
  isUntold?(file: number): boolean
}
/** Locks on files, for a kernel that has them. It hears about closing only while there are any. The lock is held. */
export interface DescriptorLocks {
  /** A process has closed one of its descriptors of this file. */
  descriptorClosed(slot: number, file: number, inode: number): void
  /** The last descriptor is closed. */
  closed(file: number, inode: number): void
  /** The thread waits for no lock any more. */
  stopWaiting(slot: number): void
}
/** What a program with threads needs to run in a memory of its own, in pages of 64 KiB. */
export interface MemoryNeeds {
  /** Memories that will do when nobody has them, and those that are best, a bit each. */
  readonly useful: number
  readonly preferred: number
  /** What it has there at first, and what it may have when the memory is new. */
  readonly pages: number
  readonly most: number
  /** So many more the engine may add to each, see `reservedFor`. */
  readonly spare: number
  readonly tables: number
}
/** In pages of 64 KiB. */
export interface MemoryLimits {
  readonly pages: number
  /** What only small programs get, so that a shell and its commands still work when a large one has taken the rest. */
  readonly spare: number
  /** The most that a small program has. */
  readonly small: number
  /**
   * For all memories that threads share, together. An engine may never give one back, so the kernel keeps them for later
   * programs, and what one program made it grow to is gone for programs with a memory of their own.
   */
  readonly shared: number
}
/** So many pages all shared memories may have together, and so many all programs. */
export interface MemoryRoom {
  readonly shared: number
  readonly all: number
}
export interface MemoryRow {
  readonly state: MemoryState
  /** What a program may have in it, what it has itself, and that with what is kept for whoever gets it. */
  readonly most: number
  readonly size: number
  readonly counts: number
}
export interface JobRequest {
  readonly kind: Job
  readonly module: number
  readonly block: number
  readonly value: number
  readonly bytes: number
  readonly arena: number
  readonly from: number
}

type UpToSeven = readonly [unknown?, unknown?, unknown?, unknown?, unknown?, unknown?, unknown?]

/** A bell and the Worker that sleeps on it. */
/** What the child of a `posix_spawn` doesn't have from its parent. */
export interface ChildStart {
  readonly beginsSession: boolean
  /** 0 for one of its own. */
  readonly group: number | undefined
  /** The signals that it holds back, a bit each. */
  readonly mask: number | undefined
  /** Those that it neither handles nor ignores. */
  readonly defaults: number
}
export interface BellOf {
  readonly worker: number
  readonly words: Int32Array
}

export class Kernel {
  readonly words: Int32Array
  readonly bytes: Uint8Array
  /** The caller's wake word as it was when an operation answered WOULD_BLOCK. */
  parkedAt = 0
  /** A process of this Worker may go on. */
  onWake: ((slot: number) => void) | undefined
  /** The file store, for a kernel that has one. */
  handles: Handles | undefined
  locks: DescriptorLocks | undefined
  /** Kinds of files that modules beside the kernel look after, from `FIRST_ADDED_KIND` on. */
  readonly types: (FileType | undefined)[] = []
  /** Something happened that lasting watches on this list are for, and a file with such watches is closed. The lock is held. */
  onWatched: ((list: number) => void) | undefined
  onWatchedClosed: ((file: number) => void) | undefined
  /** The core in Rust has closed the last use of a file in a folder of the computer. Without the lock. Answers 0 or a negative errno. */
  onClosedInFolder: ((ticket: number) => number) | undefined
  /** An open file has other lists than when the watches were made, such as a socket that has just connected. */
  onMoved: ((file: number) => void) | undefined
  /** The earliest moment at which one of the files that were asked for is ready by itself, as `sharedNow` counts. */
  soonest = Infinity
  /** Counts the changes that ask files whether they are ready. */
  asking = 0
  /** Adds the ends of pipes that modules hold, for the check of the tables. */
  onAudit: ((readers: Int32Array, writers: Int32Array) => void) | undefined
  /** An update of an ended Worker was taken back. What follows from the tables has to be worked out again. The lock is held. */
  onRecovered: (() => void) | undefined
  /** This thread doesn't go on with the call that it is in: it has left, or its process is stopped. The lock is held. */
  onAway: ((slot: number) => void) | undefined
  /** The first process of a session ends. The lock is held. */
  onLeaderEnd: ((slot: number) => void) | undefined
  /** The core in Rust: it makes these changes, or answers `undefined` when TypeScript has to. The page has it only from call to call. */
  get core(): HostCalls | undefined {
    return this.ownCore ?? this.pageCore?.ready
  }
  set core(core: HostCalls | undefined) {
    this.ownCore = core
  }
  private ownCore: HostCalls | undefined
  /** In the page: what makes its core with the first call, and has none while the page has the lock. */
  pageCore: { readonly ready: HostCalls | undefined; afterDrop?(): void } | undefined
  /** Whether Rust makes changes here too. It takes a signal that waits for a thread for one that another thread has sent. */
  private get isBesideRust(): boolean {
    return (this.ownCore ?? this.pageCore) !== undefined
  }
  /** Why a session that begins can't have this terminal, or 0. The lock is held. */
  refusesTerminal: ((terminal: number) => number) | undefined
  /** Gives it to the leader of the session. */
  giveTerminal: ((slot: number, terminal: number) => void) | undefined
  /** Test hook, called after each noted store and at the lock's edges. */
  chaos: (() => void) | undefined
  /** Runs when another Worker has no memory for a program. `isExhausted` when it was the engine that had none. */
  onStarving: ((isExhausted: boolean) => void) | undefined
  /** What `G.Starving` and `G.Exhausted` were when this Worker last gave up its own. */
  private starved = 0
  private exhausted = 0
  /** Blocks a new pipe gets, a power of two. */
  readonly mutex: SharedLock
  /** What each process runs, for `/proc`. */
  readonly commands: Commands
  private readonly log: number
  private readonly count: number
  /** Milliseconds for which programs have run in this Worker, or `NONE` before the first. */
  private ranMs = NONE
  /** Words that change by one after the unlock, and wake who sleeps on them. */
  readonly wakes: number[] = []
  /** When the system began, as `sharedNow` counts. */
  readonly began: number

  constructor(
    readonly memory: SharedArrayBuffer,
    /** Of the store, which has the lock and the undo log. */
    readonly at: KernelLayout,
    readonly worker: number,
    /** What one Worker sleeps on instead of its wake word, because programs without the tables wake it too. */
    readonly bell?: BellOf,
  ) {
    this.words = new Int32Array(memory)
    this.bytes = new Uint8Array(memory)
    this.commands = new Commands(this.words, at.processes)
    this.began = beganIn(memory)[0]!
    this.mutex = new SharedLock(new Int32Array(memory, at.base * Int32Array.BYTES_PER_ELEMENT), worker + 1)
    this.mutex.onRetired = () => {
      throw new Condemned("this Worker was told to stop")
    }
    this.log = at.base + at.undo
    this.count = at.base + Head.UNDO
    for (const add of modules.kernel) add(this)
  }

  // The lock

  lock(): void {
    this.take()
    this.chaos?.()
  }

  private take(): void {
    if (!this.mutex.take()) return
    // An update of ours threw and even its undo ran out of stack, or this is the page, which took the lock ahead.
    // The update may have been over but for the wakes, so they stay for the end of the next one. To wake somebody for nothing does no harm.
    this.words[G.WordsUndone]! += Math.abs(this.mend())
  }
  /** Undoes or finishes what the holder of the lock left half done, and says how many words that were. The lock is ours. */
  private mend(): number {
    return this.handles ? this.handles.mend() : settle(this.words, this.at)
  }

  /**
   * For the page, which may not sleep: makes `change` as soon as the lock is free, in the same step, see `SharedLock.whenTaken`.
   * `change` is one update, or calls that make one each. Afterwards the lock is free. Undefined when nothing was done:
   * after `limitMs`, or once it `isPointless` to go on.
   */
  whenTaken<T>(change: UnderLock<T>): Promise<T>
  whenTaken<T>(change: UnderLock<T>, limitMs?: number, isPointless?: () => boolean): Promise<T | undefined>
  whenTaken<T>(change: UnderLock<T>, limitMs?: number, isPointless?: () => boolean): Promise<T | undefined> {
    return this.mutex.whenTaken(() => {
      this.take()
      return this.whole(change)
    }, limitMs, isPointless)
  }
  /** The same for a change that takes the lock by itself, see `SharedLock.whenFree`. Rust makes it, if it can. */
  whenFree<T>(change: UnderLock<T>): Promise<T>
  whenFree<T>(change: UnderLock<T>, limitMs?: number, isPointless?: () => boolean): Promise<T | undefined>
  whenFree<T>(change: UnderLock<T>, limitMs?: number, isPointless?: () => boolean): Promise<T | undefined> {
    return this.mutex.whenFree(change, limitMs, isPointless)
  }
  /** The lock is ours. */
  private whole<T>(change: () => T): T {
    try {
      const result = change()
      // A call in `change` that is an update of its own has given it back already.
      if (this.mutex.held()) this.commit()
      return result
    } catch (error) {
      this.abandon()
      throw error
    }
  }
  /** Runs an update if the lock is free this moment. Never waits, so the page may use it. */
  tryUpdate(change: () => void): boolean {
    if (!this.mutex.tryTake()) return false
    this.finish(change)
    return true
  }

  /** Changes a word that others may already rely on. */
  set(at: number, value: number): void {
    const { words } = this
    const noted = words[this.count]!
    if (noted === UNDO_PAIRS) throw new RangeError("kernel update too large")
    const entry = this.log + noted * 2
    words[entry] = at
    words[entry + 1] = words[at]!
    words[this.count] = noted + 1
    words[at] = value
    if (this.chaos) this.chaos()
  }
  /** Empties a row that is taken. The same change may have freed it, and then its old words have to come back too. */
  clear(from: number, to: number): void {
    for (let at = from; at < to; at++) this.set(at, 0)
  }

  /**
   * The tables are whole here, so what came before need not be undone. Long updates, like ending a
   * process, use it after each step to keep the log short. The lock stays held.
   */
  savepoint(): void {
    this.words[this.count] = 0
    this.handles?.settle()
    this.chaos?.()
  }

  /** The last update queued a program, and no Worker was free for it. */
  unplaced = false
  /** The update is complete once the count is zero. Wakes follow the unlock. */
  commit(): void {
    this.mutex.mustHold()
    Atomics.store(this.words, this.count, 0)
    this.chaos?.()
    this.handles?.settle()
    this.mutex.drop()
    this.chaos?.()
    this.flush()
    if (this.handles?.mayReap) this.handles.reap()
  }

  /**
   * What an update leaves to do after the lock. A process sees that its wake word moved, and the Worker
   * where it lives sleeps on one word for all its processes.
   */
  private flush(): void {
    const { wakes } = this
    // Whoever is woken here may make another update at once, and wake the next ones with it. Each stays on the list until its wake
    // is through: a full stack may end it, and then the next update wakes that one again.
    while (wakes.length > 0) {
      this.wakeOne(wakes[0]!)
      wakes.shift()
    }
    if (!this.unplaced) return
    this.unplaced = false
    this.demandWorker()
  }

  private wakeOne(at: number): void {
    const { words } = this
    Atomics.add(words, at, 1)
    if (at < PROC_BASE) return void Atomics.notify(words, at)
    const slot = Math.floor((at - PROC_BASE) / P.WORDS)
    const worker = Atomics.load(words, PROC_BASE + slot * P.WORDS + P.Worker)
    // The page has no row among the Workers. It waits for the word itself.
    if (worker >= MAX_WORKERS) return void Atomics.notify(words, at)
    if (worker === this.worker) return this.onWake?.(slot)
    // Nobody needs a process that the page has ended. Until its row is used again, that has the page's number.
    if (worker === NONE || worker >= MAX_WORKERS) return
    Atomics.or(words, WORKER_BASE + worker * W.WORDS + W.Woken + (slot >>> 5), 1 << (slot % WORD_BITS))
    this.wakeWorker(worker)
  }
  /** The process that was told first when `takeWoken` last had several. */
  private firstWoken = 0
  /**
   * Calls `on` for each process here that another Worker has woken since the last time, however many wait. Whoever goes on first
   * may take all that the others were woken for too, so it begins behind the one that was first the last time.
   */
  takeWoken(on: (slot: number) => void): void {
    if (this.core) return this.takeFrom(this.core, on)
    const { words, firstWoken } = this
    const { maskWords } = this.at
    const row = WORKER_BASE + this.worker * W.WORDS + W.Woken
    let [first, last] = [NONE, NONE]
    const tell = (slot: number): void => {
      if (first === NONE) first = slot
      last = slot
      on(slot)
    }
    let open = -2 << (firstWoken % WORD_BITS)
    // The part where it begins comes once more at the end, with its other processes.
    for (let i = 0; i <= maskWords; i++) {
      const part = ((firstWoken >>> 5) + i) % maskWords
      const mine = open
      open = -1
      if ((Atomics.load(words, row + part) & mine) === 0) continue
      eachOf(Atomics.and(words, row + part, ~mine) & mine, part * WORD_BITS, tell)
    }
    if (first !== last) this.firstWoken = first
  }
  private takeFrom(core: HostCalls, on: (slot: number) => void): void {
    let [first, last] = [NONE, this.firstWoken]
    // Others may keep waking processes here. They move this Worker's wake word again, so it comes back for those.
    for (let left = this.at.maskWords * WORD_BITS; left > 0; left--) {
      const slot = core.takeWoken(last)
      if (slot === NONE) break
      if (first === NONE) first = slot
      last = slot
      on(slot)
    }
    if (first !== NONE && first !== last) this.firstWoken = first
  }

  wakeWorker(worker: number): void {
    const at = WORKER_BASE + worker * W.WORDS + W.Wake
    Atomics.add(this.words, at, 1)
    if (worker === this.bell?.worker) return ring(this.bell.words)
    Atomics.notify(this.words, at)
  }

  /** Something outside the tables that `slot` waits for has happened. */
  wakeProcess(slot: number): void {
    if (!this.core?.wakeProcess(slot)) this.wakeOne(PROC_BASE + slot * P.WORDS + P.Wake)
  }

  /** Takes back the update that is being made. */
  undoAll(): void {
    settle(this.words, this.at)
  }

  /**
   * For a call in Rust that has found the lock taken: waits until it is free, and repairs what an earlier call has left. The call
   * takes the lock by itself then, and counts its turn when it has given it back.
   */
  awaitLock(): void {
    this.mutex.countsTurns = false
    try {
      this.update(() => {})
    } finally {
      this.mutex.countsTurns = true
    }
  }
  /** Runs one update. A throw inside, such as a guest's exhausted stack, changes nothing. */
  update<T>(change: () => T): T {
    return this.change(this, change)
  }
  /** The same with a method of `owner`. It needs no new function for each change, and a garbage collector may keep those for long. */
  change<T, Given extends UpToSeven>(owner: object, method: (...given: Given) => T, ...given: Given): T
  change(owner: object, method: (...given: unknown[]) => unknown, a?: unknown, b?: unknown, c?: unknown, d?: unknown, e?: unknown, f?: unknown, g?: unknown): unknown {
    this.lock()
    try {
      const result = method.call(owner, a, b, c, d, e, f, g)
      this.commit()
      return result
    } catch (error) {
      this.abandon()
      throw error
    }
  }
  private finish<T>(change: () => T): T {
    try {
      const result = change()
      this.commit()
      return result
    } catch (error) {
      this.abandon()
      throw error
    }
  }

  /**
   * Undoes an update that threw, or finishes it if it was over but for what follows it. If the throw came after the unlock, somebody else may hold the lock
   * already, and there is nothing left to undo. This may run out of stack too: then the lock stays
   * ours, and the next call finishes the job. A fast call does not catch what cuts it off, so the host comes here for it.
   */
  abandon(): void {
    // A Worker that was told to stop may have won the lock just before the throw. Then `take` only gives it back.
    if (this.mutex.held() && this.mutex.take()) {
      this.mend()
      this.mutex.drop()
    }
    this.flush()
  }

  /** Throws `Condemned` when this Worker was told to stop, as the next change would. */
  heed(): void {
    if (this.mutex.isRetired) this.mutex.onRetired()
  }

  /** Says what this Worker does now, and answers what it did before. */
  doing(what: Doing): Doing {
    const at = this.worker < MAX_WORKERS ? WORKER_BASE + this.worker * W.WORDS + W.Doing : G.DiskDoing
    const before = this.words[at] as Doing
    this.words[at] = what
    return before
  }
  /** One line per process and Worker, for a hang. */
  describe(): string[] {
    const lines: string[] = [`lock ${this.mutex.holder}`]
    for (let slot = 0, end = this.procHigh; slot < end; slot++) {
      if (this.proc(slot, P.State) === ProcState.Free) continue
      const fields = ["State", "Status", "Pid", "Parent", "Home", "Worker", "Kill", "Pending", "Blocked", "Caught", "Job", "Wake", "Suspended", "Critical", "Threads", "Futex", "Exit", "Still", "Active"] as const
      lines.push(`${slot}: ${fields.map((name) => `${name} ${this.proc(slot, P[name])}`).join(", ")}`)
    }
    for (let worker = 0; worker < MAX_WORKERS; worker++) {
      const row = WORKER_BASE + worker * W.WORDS
      if (this.words[row + W.State]) lines.push(`worker ${worker}: state ${this.words[row + W.State]}, wake ${this.words[row + W.Wake]}, doing ${Doing[this.words[row + W.Doing]!]}`)
    }
    lines.push(`disk Worker: doing ${Doing[this.words[G.DiskDoing]!]}`)
    return lines
  }

  // Memory that belongs to a Worker, not to a process

  /**
   * This Worker has `pages` more, or fewer. Answers how many it has then. Only the Worker itself writes the word, so it
   * needs no lock. It outlives terminate(): the browser may take seconds to stop a Worker, and its memory is in use until then.
   */
  countMemory(pages: number): number {
    const at = WORKER_BASE + this.worker * W.WORDS + W.Pages
    return this.core?.countMemory(pages) ?? Atomics.add(this.words, at, pages) + pages
  }
  /** The same for how many memories those pages are in. */
  countMemories(change: number): number {
    const at = WORKER_BASE + this.worker * W.WORDS + W.Memories
    return this.core?.countMemories(change) ?? Atomics.add(this.words, at, change) + change
  }
  /** What the programs of all Workers have together, in pages. An ended Worker's count until `recover`. */
  memoryHeld(): number {
    return this.heldIn(W.Pages)
  }
  /** How many memories the programs of all Workers have. Those that threads share are not among them. */
  memoriesHeld(): number {
    return this.heldIn(W.Memories)
  }
  private heldIn(word: W.Pages | W.Memories): number {
    let all = 0
    for (let worker = 0; worker < MAX_WORKERS; worker++) all += Atomics.load(this.words, WORKER_BASE + worker * W.WORDS + word)
    return all
  }
  /**
   * Count `pages` more, unless all programs would then have more than `most` with the memories that threads share. Two that ask at
   * once may both hear no.
   */
  reserveMemory(pages: number, most: number): boolean {
    if (this.core) return this.core.reserveMemory(pages, most)
    this.countMemory(pages)
    // In this order: what somebody is counting for a shared memory leaves the first number once it is in the second.
    if (this.memoryHeld() + this.sharedHeld() <= most) return true
    this.countMemory(-pages)
    return false
  }

  /** Asks all other Workers to give up what they only keep. This one has done so. */
  starve(isExhausted: boolean): void {
    const count = this.core?.starve(isExhausted) ?? this.starveHere(isExhausted)
    const seen = isExhausted ? this.exhausted : this.starved
    // Another Worker has asked too since the last look, which is still to be heard.
    if (count !== ((seen + 1) | 0)) return
    if (isExhausted) this.exhausted = count
    else this.starved = count
  }
  private starveHere(isExhausted: boolean): number {
    const before = Atomics.add(this.words, isExhausted ? G.Exhausted : G.Starving, 1)
    this.wakeEveryone()
    return (before + 1) | 0
  }

  // Death of a Worker

  /**
   * Called by another agent once `worker` has provably stopped. If it held the lock, its half-done
   * change, in these tables or in the store, is undone or finished, and the lock passes to the caller.
   * Then its processes end and everybody looks again, because the dead Worker may have committed a
   * change and not told anyone.
   */
  async recover(worker: number, isPointless?: () => boolean): Promise<{ heldLock: boolean; undone: number }> {
    if (this.core) return this.recoverWith(this.core, worker, isPointless)
    const heldLock = this.inheritLock(worker + 1)
    const undone = heldLock ? this.mend() : 0
    if (heldLock) this.whole(() => this.clearAfter(worker, undone))
    else await this.whenTaken(() => this.clearAfter(worker, undone), Infinity, isPointless)
    this.wakeEveryone()
    if (this.handles) await this.freeOwn(this.handles, worker, isPointless)
    return { heldLock, undone }
  }
  /** What the Worker had for itself, and no process. */
  private async freeOwn(handles: Handles, worker: number, isPointless?: () => boolean): Promise<void> {
    for (const handle of handles.orphansOf(worker)) await this.whenTaken(() => handles.close(handle), Infinity, isPointless)
    while (await this.whenTaken(() => handles.freeHeld(worker), Infinity, isPointless)) {}
    if (handles.mayReap) await handles.reapLater()
  }
  /** It has counted what it put back. */
  private async recoverWith(core: HostCalls, worker: number, isPointless?: () => boolean): Promise<{ heldLock: boolean; undone: number }> {
    const undone = core.takeOver(worker)
    // Only the page can find the lock taken here. Then it may give up before the Worker is buried.
    await this.whenFree(() => core.bury(worker), Infinity, isPointless)
    // Also what the Worker has left of a file that it was freeing.
    while (await this.whenFree(() => core.reapStep(), Infinity, isPointless)) {}
    return { heldLock: undone !== undefined, undone: undone ?? 0 }
  }
  private clearAfter(worker: number, undone: number): void {
    const { words } = this
    this.finishClosed()
    this.onRecovered?.()
    const row = WORKER_BASE + worker * W.WORDS
    this.set(row + W.State, WorkerState.Dead)
    this.endWorkerProcesses(worker, 0)
    this.releaseRows(worker)
    this.retag(QUARANTINE_TAG + worker, 0)
    this.forgetMemories(worker)
    this.set(row + W.Memories, 0)
    this.set(row + W.Load, 0)
    this.set(row + W.Active, 0)
    this.set(row + W.Spare, 0)
    this.set(row + W.Pages, 0)
    this.set(row + W.Dropped, 0)
    words[G.Deaths]!++
    if (undone > 0) words[G.UpdatesUndone]!++
    words[G.WordsUndone]! += Math.max(0, undone)
  }
  /** Whether the ended `owner` still held the lock, which is ours now. Somebody who waits for it may be quicker. */
  private inheritLock(owner: number): boolean {
    if (!this.mutex.takeOver(owner)) return false
    this.words[G.LocksRecovered]!++
    return true
  }

  /**
   * Stops `worker` from ever changing the tables again, before anyone calls terminate(). The caller
   * holds the lock, so the Worker is not inside an update now, and it checks the mark after every
   * lock it takes. Nobody has to wait for the browser to stop it.
   *
   * Its programs end now for everybody: their exit status, pipes, locks and wake-ups. But until it has
   * stopped, it may still store what takes no lock. So whatever it may write that way stays out of use
   * until `recover`: blocks (`QUARANTINE_TAG`), the rows of its processes and threads (`P.HeldBy`), and
   * what these have open in the file store (`staysOpen`).
   */
  condemn(worker: number): void {
    if (this.core?.condemn(worker)) return
    this.take()
    this.mutex.retire(worker + 1)
    this.set(WORKER_BASE + worker * W.WORDS + W.State, WorkerState.Dead)
    this.endWorkerProcesses(worker, QUARANTINE_TAG + worker)
    this.commit()
    this.wakeEveryone()
  }

  /**
   * The disk Worker has provably stopped, and `loseDisk` has ended what it was doing. Wake who waits for it, and everybody
   * else: it may have taken some from the list and ended before it woke them.
   */
  async endDiskWaits(isPointless?: () => boolean): Promise<void> {
    if (this.core && (await this.whenFree(() => this.core?.endDiskWaits(), Infinity, isPointless))) return
    await this.whenTaken(() => this.wakeWaiters(G.DiskWait), Infinity, isPointless)
    this.wakeEveryone()
  }

  /**
   * For a page that gives up the whole system. Every Worker is marked and woken, so that none sleeps
   * when terminate() comes: Chromium would keep a sleeping one for two seconds. Nobody uses the tables afterwards.
   */
  dismissAll(): void {
    if (!this.core?.dismissAll()) this.change(this, this.dismissAllLocked)
  }
  private dismissAllLocked(): void {
    for (let worker = 0; worker < MAX_WORKERS; worker++) this.mutex.retire(worker + 1)
    this.wakeEveryone()
  }

  /** The number of a process of `worker` that has to end and is still there, or `NONE`. A stopped one only ends once it goes on. Only a hint. */
  dyingIn(worker: number): number {
    const { words } = this
    for (let slot = 0, end = this.procHigh; slot < end; slot++) {
      const row = rowOf(slot)
      if (words[row + P.State] === ProcState.Running && words[row + P.Worker] === worker && this.isEnding(slot)) return words[row + P.Pid]!
    }
    return NONE
  }
  private endWorkerProcesses(worker: number, blockTag: number): void {
    const { words } = this
    for (let slot = 0, end = this.procHigh; slot < end; slot++) {
      const row = PROC_BASE + slot * P.WORDS
      if (words[row + P.State] !== ProcState.Running || words[row + P.Worker] !== worker) continue
      if (blockTag !== 0) this.set(row + P.HeldBy, worker + 1)
      this.retag(slot + 1, blockTag, this.nextJobBlocks(row))
      if (blockTag !== 0) for (const memory of [this.memoryOf(slot), this.keptFor(slot)]) if (memory !== NONE) this.mark(MEMORY_BASE + memory * M.WORDS + M.Lost, worker, true)
      this.savepoint()
      this.leaveLocked(slot, signaled(Signal.KILL))
      this.savepoint()
    }
  }

  /** The Worker can't write any more. Its rows, and what they had open, can be somebody else's now. */
  private releaseRows(worker: number): void {
    const { words } = this
    for (let slot = 0; slot < this.at.processes; slot++) {
      const row = rowOf(slot)
      if (words[row + P.HeldBy] !== worker + 1) continue
      for (const use of [P.Uses, P.UsesToo]) this.dropKept(row + use)
      // Its first thread is gone, and others may still run, or have asked for the next program.
      const goesOn = words[row + P.State] === ProcState.Running
      const high = goesOn ? 0 : words[row + P.FdHigh]!
      for (let fd = 0; fd < high; fd++) this.dropKept(row + P.Fds + fd)
      this.set(row + P.HeldBy, 0)
      if (goesOn) this.finishWhenLeft(slot)
      this.savepoint()
    }
  }
  private dropKept(at: number): void {
    const file = (this.words[at]! & FD_FILE) - 1
    if (file === NONE) return
    this.set(at, 0)
    this.dropFile(file)
    this.savepoint()
  }
  /**
   * Whether an open file of this process or thread stays open when it ends. A Worker moves the position of a file that only
   * one process has without the lock, so it must be over before somebody else gets the file, or has it alone.
   */
  private staysOpen(row: number, file: number): boolean {
    return this.words[row + P.HeldBy] !== 0 && isStored(this.words[FILE_BASE + file * F.WORDS + F.Kind]!)
  }
  /** The locks of a file that stays open like that go at once: those of the process, and those of the file with the last process that had it. */
  private unlockKept(slot: number, file: number): void {
    if (this.words[G.Locks] === 0) return
    const inode = this.inodeOf(file)
    this.locks!.descriptorClosed(slot, file, inode)
    if (this.isOnlyKept(slot, file)) this.locks!.closed(file, inode)
  }
  /** Whether nobody has `file` but `ending` and processes that are over. */
  private isOnlyKept(ending: number, file: number): boolean {
    const { words } = this
    let others = this.fileWord(file, F.Refs)
    for (let slot = 0; slot < this.at.processes; slot++) {
      const row = rowOf(slot)
      if (words[row + P.HeldBy] === 0) continue
      for (const use of [P.Uses, P.UsesToo]) if (words[row + use] === file + 1) others--
      if (slot !== ending && words[row + P.State] === ProcState.Running) continue
      const end = row + P.Fds + words[row + P.FdHigh]!
      for (let at = row + P.Fds; at < end; at++) if ((words[at]! & FD_FILE) === file + 1) others--
    }
    return others === 0
  }

  private wakeEveryone(): void {
    const { words } = this
    this.mutex.wakeAll()
    for (let slot = 0; slot < this.at.processes; slot++) {
      Atomics.add(words, PROC_BASE + slot * P.WORDS + P.Wake, 1)
      if (words[PROC_BASE + slot * P.WORDS + P.Worker] === this.worker) this.onWake?.(slot)
    }
    for (let worker = 0; worker < MAX_WORKERS; worker++) {
      const row = WORKER_BASE + worker * W.WORDS + W.Woken
      for (let part = 0; part < this.at.maskWords; part++) Atomics.store(words, row + part, -1)
      this.wakeWorker(worker)
    }
  }

  // Blocks of shared data: pipe buffers, arguments and fork memory

  /** Where a block begins, in bytes. */
  blockAt(block: number): number {
    return this.at.blockBytes + block * BLOCK_BYTES
  }
  allocate(count: number, tag: number, isForPage = false): number {
    const { blocks } = this.at
    const end = isForPage ? blocks : blocks - Kept.Blocks
    const first = this.freeRun(count, end)
    const found = first === NONE && this.takeBack() ? this.freeRun(count, end) : first
    if (found === NONE) return NONE
    for (let i = 0; i < count; i++) this.set(BLOCK_BASE + found + i, tag)
    this.set(G.Blocks, this.words[G.Blocks]! + count)
    return found
  }
  private freeRun(count: number, end: number): number {
    let run = 0
    for (let block = 0; block < end; block++) {
      run = this.words[BLOCK_BASE + block] === 0 ? run + 1 : 0
      if (run === count) return block - count + 1
    }
    return NONE
  }

  free(first: number, count: number): void {
    for (let i = 0; i < count; i++) this.set(BLOCK_BASE + first + i, 0)
    this.set(G.Blocks, this.words[G.Blocks]! - count)
  }
  /** Whether somebody who can do without may have a block. */
  hasSpareBlock(): boolean {
    return this.words[G.Blocks]! < this.at.blocks - KEPT_BLOCKS || this.takeBack()
  }
  /** Frees the blocks of pipes with nothing in them. Nothing is lost when this is undone. */
  private takeBack(): boolean {
    const { words } = this
    let found = false
    for (let pipe = 0; pipe < this.at.pipes; pipe++) {
      const row = PIPE_BASE + pipe * I.WORDS
      if (words[row + I.State] === 0 || words[row + I.Block] === NONE || this.held(pipe) > 0) continue
      this.free(words[row + I.Block]!, 1)
      this.set(row + I.Block, NONE)
      this.set(row + I.Bytes, SMALL_PIPE_BYTES)
      found = true
    }
    return found
  }

  /** Reserves blocks for a job of `slot`. They return with the job, or with the process. */
  reserve(slot: number, bytes: number): number {
    return this.core?.reserve(slot, bytes) ?? this.change(this, this.reserveLocked, slot, bytes)
  }
  private reserveLocked(slot: number, bytes: number): number {
    // Of what is kept for the page, the first program that it starts may have some.
    const home = this.words[rowOf(slot) + P.Home]!
    const isForPage = this.isPage(home) || this.isPage(this.words[rowOf(home) + P.Parent]!)
    return this.allocate(Math.ceil(bytes / BLOCK_BYTES), slot + 1, isForPage)
  }

  releaseBlocks(first: number, bytes: number): void {
    if (!this.core?.releaseBlocks(first, bytes)) this.change(this, this.releaseBlocksLocked, first, bytes)
  }
  private releaseBlocksLocked(first: number, bytes: number): void {
    this.free(first, Math.ceil(bytes / BLOCK_BYTES))
  }

  data(block: number, bytes: number): Uint8Array {
    return new Uint8Array(this.memory, this.blockAt(block), bytes)
  }

  // Processes

  /** Whether this is the page's own agent. It may take the last rows of each table, see `Kept`. */
  private isPage(slot: number): boolean {
    return slot !== NONE && this.words[rowOf(slot) + P.IsPage] !== 0
  }
  /** From this row on, no process has one. Whoever looks at all of them stops here. */
  get procHigh(): number {
    return this.words[G.ProcHigh]!
  }
  /** Nobody has this row any more. */
  private vacate(slot: number): void {
    const { words } = this
    this.set(rowOf(slot) + P.State, ProcState.Free)
    // The row of a thread has a number of its own, for which nobody can have a descriptor.
    tellOfLife(this, words[rowOf(slot) + P.Pid]!, Life.Gone)
    if (words[G.Over]) this.wakes.push(G.OverWake)
    let high = words[G.ProcHigh]!
    if (slot + 1 !== high) return
    while (high > 0 && words[rowOf(high - 1) + P.State] === ProcState.Free) high--
    this.set(G.ProcHigh, high)
  }
  freeSlot(isForPage = false): number {
    const { words } = this
    const { processes } = this.at
    const end = isForPage ? processes : processes - Kept.Procs
    for (let slot = 0; slot < end; slot++)
      if (words[PROC_BASE + slot * P.WORDS + P.State] === ProcState.Free && words[PROC_BASE + slot * P.WORDS + P.HeldBy] === 0) return slot
    return NONE
  }

  /** As on Linux, the numbers begin again after the last one, and those that a process, a group, a session or a terminal still has are left out. */
  private newPid(): number {
    const { words } = this
    let pid = words[G.NextPid]! || FIRST_PID
    while (words[G.PidsAgain] && this.isPidTaken(pid)) pid = pid === LAST_PID ? FIRST_PID : pid + 1
    if (pid === LAST_PID) this.set(G.PidsAgain, 1)
    this.set(G.NextPid, pid === LAST_PID ? FIRST_PID : pid + 1)
    return pid
  }
  private isPidTaken(pid: number): boolean {
    const { words } = this
    for (let slot = 0, end = this.procHigh; slot < end; slot++) {
      const row = rowOf(slot)
      if (words[row + P.State] === ProcState.Free) continue
      if (words[row + P.Pid] === pid || words[row + P.Group] === pid || words[row + P.Session] === pid) return true
      // The leader of a session that lost its terminal still ends the group that was in its foreground.
      if (words[row + P.Terminal] === -pid) return true
      if (appOf(this, slot) === pid) return true
    }
    return this.isInForeground(pid)
  }
  /** A terminal keeps the group in its foreground also when all of that group have ended, until its session names another. */
  private isInForeground(group: number): boolean {
    const { words } = this
    for (let row = TERMINAL_BASE; row < TERMINAL_BASE + MAX_TERMINALS * T.WORDS; row += T.WORDS) if (words[row + T.State] && words[row + T.Foreground] === group) return true
    return false
  }

  /** Fills a free slot. Nobody reads it until its state changes, so only the state is noted for an undo. */
  claim(slot: number, parent: number, group: number, state: ProcState): number {
    const { words } = this
    const row = PROC_BASE + slot * P.WORDS
    const pid = this.newPid()
    const wake = words[row + P.Wake]!
    words.fill(0, row + 1, row + P.Fds + words[row + P.FdHigh]!)
    words[row + P.Wake] = wake
    words[row + P.Pid] = pid
    words[row + P.Parent] = parent
    words[row + P.Group] = group || pid
    words[row + P.Session] = pid
    words[row + P.Worker] = NONE
    words[row + P.Umask] = FIRST_UMASK
    words[row + P.Home] = slot
    words[row + P.Thread] = MAIN_THREAD
    this.set(row + P.State, state)
    if (slot >= words[G.ProcHigh]!) this.set(G.ProcHigh, slot + 1)
    return pid
  }

  /** The agent that starts the first program and reads its output, or an errno. */
  createHost(worker: number, uid = 0, gid = 0): number {
    return this.core?.createHost(uid, gid) ?? this.change(this, this.createHostLocked, worker, uid, gid)
  }
  private createHostLocked(worker: number, uid: number, gid: number): number {
    const slot = this.freeSlot(true)
    if (slot === NONE) return -Errno.AGAIN
    this.claim(slot, NONE, 0, ProcState.Running)
    this.set(PROC_BASE + slot * P.WORDS + P.Worker, worker)
    this.commands.born(NONE, slot)
    // Nobody reads the row of a new process yet.
    this.words[rowOf(slot) + P.IsPage] = 1
    this.words[rowOf(slot) + P.Uid] = uid
    this.words[rowOf(slot) + P.Gid] = gid
    return slot
  }

  /** The child's table row. It runs in the caller's own Worker until `dispatchJob` moves it. `caller` may be any thread. */
  fork(caller: number): number {
    return this.core?.fork(caller) ?? this.change(this, this.forkLocked, caller)
  }
  private forkLocked(caller: number): number {
    const { words } = this
    const own = rowOf(caller)
    const slot = this.freeSlot(this.isPage(words[own + P.Home]!))
    // A signal that ends the caller's group has not seen this child, so nobody would end it.
    if (slot === NONE || words[own + P.Kill] !== 0 || this.isAtLimit) return -Errno.AGAIN
    const parent = words[own + P.Home]!
    const from = rowOf(parent)
    this.claim(slot, parent, words[from + P.Group]!, ProcState.Running)
    const row = PROC_BASE + slot * P.WORDS
    words[row + P.Worker] = words[own + P.Worker]!
    words[row + P.Umask] = words[from + P.Umask]!
    words[row + P.Blocked] = words[own + P.Blocked]!
    // The thread that called is the first one of the child, and libc names it so. But its locks still know it by the number
    // that it had, so no other thread of the child gets that.
    words[row + P.LastThread] = words[from + P.LastThread]!
    words[row + P.Caught] = words[from + P.Caught]!
    words[row + P.Ignored] = words[from + P.Ignored]!
    words[row + P.Critical] = words[own + P.Critical]!
    words[row + P.NoChildWait] = words[from + P.NoChildWait]!
    words[row + P.NoChildStop] = words[from + P.NoChildStop]!
    words[row + P.Session] = words[from + P.Session]!
    words[row + P.Terminal] = words[from + P.Terminal]!
    words[row + P.FileLimit] = words[from + P.FileLimit]!
    words[row + P.FileLimitHard] = words[from + P.FileLimitHard]!
    words[row + P.Uid] = words[from + P.Uid]!
    words[row + P.Gid] = words[from + P.Gid]!
    words[row + P.Gateway] = words[from + P.Gateway]!
    words[row + P.Pages] = words[from + P.Pages]!
    words[row + P.Cwd] = words[from + P.Cwd]!
    if (words[row + P.Cwd]) this.addRef(words[row + P.Cwd]! - 1)
    const high = words[from + P.FdHigh]!
    words[row + P.FdHigh] = high
    for (let fd = 0; fd < high; fd++) {
      const word = words[from + P.Fds + fd]!
      if (word === 0) continue
      words[row + P.Fds + fd] = word
      this.addRef((word & FD_FILE) - 1)
    }
    joinApp(this, parent, slot)
    this.commands.born(parent, slot, caller)
    return slot
  }

  /** The row of a child for `posix_spawn`. Or a negative errno, and then there is no child. */
  spawnChild(caller: number, start: ChildStart): number {
    const child = this.core?.spawnChild(caller, start)
    if (child !== undefined) return child
    const slot = this.fork(caller)
    if (slot < 0) return slot
    const errno = this.change(this, this.beginChildLocked, slot, start)
    if (errno >= 0) return slot
    this.forgetChild(slot)
    this.end(slot, exited(NEVER_BEGAN))
    return errno
  }
  private beginChildLocked(slot: number, { beginsSession, group, mask, defaults }: ChildStart): number {
    const row = rowOf(slot)
    this.set(row + P.Critical, 0)
    for (let signal = 1; signal <= MAX_SIGNAL; signal++)
      if (defaults & bitOf(signal) & ~UNCATCHABLE) this.disposeLocked(slot, signal, Disposition.Default, false, false)
    if (mask !== undefined) this.changeMaskLocked(MaskChange.Set, mask, row)
    // In the order of Linux's C libraries.
    const session = beginsSession ? this.setsidLocked(slot) : 0
    if (session < 0 || group === undefined) return session
    return group < 0 ? -Errno.INVAL : this.setpgidLocked(slot, slot, group)
  }

  /** The job's blocks go to the process that will run it, whoever reserved them, and end with it. So does the file of a program that `opener` has opened. */
  setJob(slot: number, job: JobRequest, opener = slot): void {
    const row = PROC_BASE + slot * P.WORDS
    const blocks = Math.ceil(job.bytes / BLOCK_BYTES)
    for (let i = 0; i < blocks; i++) this.set(BLOCK_BASE + job.block + i, slot + 1)
    this.set(row + P.Job, job.kind)
    this.set(row + P.JobModule, job.module)
    this.set(row + P.JobBlock, job.block)
    this.set(row + P.JobValue, job.value)
    this.set(row + P.JobBytes, job.bytes)
    this.set(row + P.JobArena, job.arena)
    this.set(row + P.JobFrom, job.from)
    if (job.kind !== Job.Exec) return
    // That of the program before, whose threads need it no more.
    this.closeProgramLocked(row)
    if (job.module !== NONE) return
    this.set(row + P.Program, this.words[rowOf(opener) + P.Uses]!)
    this.set(rowOf(opener) + P.Uses, 0)
  }

  /** Gives `slot`, which has a job, to an idle Worker, or else puts it into the queue. */
  place(slot: number): void {
    const row = rowOf(slot)
    const kind = this.words[row + P.Job]!
    const memory = this.memoryOfJob(row, kind, this.words[row + P.JobFrom]!)
    this.placeJob(slot, this.idleWorker(this.words[row + P.JobModule]!, kind, memory))
  }
  private placeJob(slot: number, worker: number): void {
    this.set(QUEUE_BASE + slot, clock())
    if (worker !== NONE) {
      this.set(WORKER_BASE + worker * W.WORDS + W.State, WorkerState.Busy)
      return this.placeIn(slot, worker)
    }
    const row = rowOf(slot)
    this.set(row + P.State, ProcState.Ready)
    this.set(row + P.Worker, NONE)
    this.set(G.Queued, this.words[G.Queued]! + 1)
  }

  /** The process or thread in `row` is about to go, and waits for a Worker no more. */
  private unqueue(row: number): void {
    if (this.words[row + P.State] === ProcState.Ready) this.set(G.Queued, this.words[G.Queued]! - 1)
  }

  /** The one with the lowest number, so that those added last have the least to do and can go again. */
  private idleWorker(module: number, kind: Job, memory = NONE): number {
    for (let worker = 0; worker < MAX_WORKERS; worker++) {
      if (worker !== this.worker && this.isIdle(worker, module, kind) && this.hasMemory(worker, memory)) return worker
    }
    return NONE
  }

  /** Whether `worker` is idle and has what such a job needs. Without the lock, so only a hint, like the next one. */
  isIdle(worker: number, module: number, kind: Job): boolean {
    return this.words[WORKER_BASE + worker * W.WORDS + W.State] === WorkerState.Idle && this.knows(module, kind, worker)
  }
  /** The same for any other Worker. */
  hasIdleWorker(module: number, kind: Job): boolean {
    return this.idleWorker(module, kind) !== NONE
  }

  /** The page keeps an eye on this word, and then starts `missingWorkers` up to its limit. */
  demandWorker(): void {
    if (this.core?.demandWorker()) return
    Atomics.add(this.words, G.Demand, 1)
    Atomics.notify(this.words, G.Demand)
  }

  /**
   * Moves a process of this Worker to an idle one. With none idle it stays, unless `queue` is set: then a Worker
   * that has nothing to do takes it, or one that the page starts.
   */
  dispatchJob(slot: number, job: JobRequest, queue: boolean): boolean {
    return this.core?.sendJob(slot, queue ? JobFor.ANYBODY : JobFor.IDLE, job) ?? this.change(this, this.dispatchJobLocked, slot, job, queue)
  }
  private dispatchJobLocked(slot: number, job: JobRequest, queue: boolean): boolean {
    const row = rowOf(slot)
    const memory = this.memoryOfJob(row, job.kind, job.from)
    const worker = this.idleWorker(job.module, job.kind, memory)
    // Only the sender may know a reused memory. Keep running here if nobody can take it now.
    if (worker === NONE && (!queue || (memory !== NONE && this.words[row + P.KeptMemory] !== 0))) return false
    this.setJob(slot, job)
    this.placeJob(slot, worker)
    return true
  }

  /** How many processes are in the queue. Without the lock, so only a hint. */
  get queued(): number {
    return Atomics.load(this.words, G.Queued)
  }
  /** This Worker says that there should be one with nothing to do, for whatever starts next. */
  get needsSpare(): boolean {
    return this.words[WORKER_BASE + this.worker * W.WORDS + W.Spare] === 1
  }
  set needsSpare(needs: boolean) {
    if (!this.core?.setSpare(needs)) this.words[WORKER_BASE + this.worker * W.WORDS + W.Spare] = Number(needs)
  }
  /** How many Workers have nothing to do, beside the one that somebody may need. Negative when that one is missing. */
  get spareWorkers(): number {
    let idle = 0
    let needed = 0
    for (let row = WORKER_BASE; row < WORKER_BASE + MAX_WORKERS * W.WORDS; row += W.WORDS) {
      if (this.words[row + W.State] === WorkerState.Idle) idle++
      needed = Math.max(needed, this.words[row + W.Spare]!)
    }
    return idle - needed
  }
  /** How many Workers the page should start now, while `starting` others are on their way. */
  missingWorkers(starting: number): number {
    // An idle Worker may lack what a queued process needs, so it does not count for the queue.
    return Math.max(0, this.queued + Number(this.spareWorkers < 0) - starting)
  }
  /** How many more Workers may come. The page changes it. */
  get room(): number {
    return Atomics.load(this.words, G.Room)
  }
  set room(workers: number) {
    if (!this.core?.setRoom(workers)) Atomics.store(this.words, G.Room, workers)
  }
  /** How long ago the process in `slot` was sent, in milliseconds. */
  queueTime(slot: number, now = clock()): number {
    // The clock of a computer can be put back. Then the time says nothing, and the process has waited enough.
    return Math.abs((now - this.words[QUEUE_BASE + slot]!) | 0)
  }
  /** The same for the one that this Worker would take first, or -1 when there is none. */
  get longestQueueTime(): number {
    const slot = this.queuedJob()
    return slot === NONE ? NONE : this.queueTime(slot)
  }
  /**
   * Whether a busy Worker should take a process from the queue: no other Worker will come soon, and of those that could
   * take it this one has the least to do.
   */
  get mayShare(): boolean {
    const slot = this.queuedJob()
    if (slot === NONE || this.mayStillStart(this.queueTime(slot))) return false
    return this.leastActive((worker) => this.canStart(rowOf(slot), worker)) >= this.active(this.worker)
  }
  /** Whether a new Worker is likely to take a process that has `waited` in the queue for so long. */
  private mayStillStart(waited: number): boolean {
    if (this.room === 0) return false
    if (waited <= PATIENCE_MS) return true
    // Each takes one. Those that are too many share the Workers that there are.
    return waited <= START_PATIENCE_MS && this.queued <= this.startingWorkers
  }
  /** How many Workers the page has begun to start that take no processes yet. */
  private get startingWorkers(): number {
    let starting = 0
    for (let row = WORKER_BASE; row < WORKER_BASE + LANES * W.WORDS; row += W.WORDS)
      if (this.words[row + W.State] === WorkerState.Off && this.words[row + W.Birth] !== NO_BIRTH) starting++
    return starting
  }
  /** Whether a process that leaves this busy Worker could have a better place. Without the lock, so only a hint. */
  isWorthLeaving(module: number, kind: Job): boolean {
    // Its own place in this Worker goes with it.
    return this.room > 0 || this.hasIdleWorker(module, kind) || this.leastActive((worker) => this.knows(module, kind, worker)) < this.active(this.worker) - 1
  }
  /** What the least busy of the other Workers that `could` take a process has to do. One that has nothing to do yet has just been given something. */
  private leastActive(could: (worker: number) => boolean): number {
    let least = Infinity
    for (let worker = 0; worker < MAX_WORKERS; worker++) {
      if (worker === this.worker || this.words[WORKER_BASE + worker * W.WORDS + W.State] !== WorkerState.Busy) continue
      if (!could(worker)) continue
      least = Math.min(least, Math.max(1, this.active(worker)))
    }
    return least
  }
  private active(worker: number): number {
    return this.words[WORKER_BASE + worker * W.WORDS + W.Active]!
  }
  /** Says how many of this Worker's processes run or could run. */
  setActive(processes: number): void {
    if (!this.core?.setActive(processes)) this.words[WORKER_BASE + this.worker * W.WORDS + W.Active] = processes
  }

  /** Moves a process to one certain Worker, which takes it when it can. */
  giveJob(slot: number, worker: number, job: JobRequest): void {
    if (!this.core?.sendJob(slot, worker, job)) this.change(this, this.giveJobLocked, slot, worker, job)
  }
  private giveJobLocked(slot: number, worker: number, job: JobRequest): void {
    this.setJob(slot, job)
    this.placeIn(slot, worker)
  }
  private placeIn(slot: number, worker: number): void {
    const row = rowOf(slot)
    this.set(row + P.Worker, worker)
    this.set(row + P.State, ProcState.Running)
    this.wakes.push(row + P.Wake)
  }

  /**
   * A process that was given to this Worker and has not started here, or else a queued one if `mayQueue`. It makes the
   * Worker busy in the same step. Otherwise it could be given another one that it finds only after the first has ended.
   */
  nextJob(mayQueue = true): number {
    return this.core?.nextJob(mayQueue) ?? this.findNextJob(mayQueue)
  }
  private findNextJob(mayQueue: boolean): number {
    // Without the lock first, because this is asked often and seldom true.
    if (this.givenJob() === NONE && !(mayQueue && this.queuedJob() !== NONE)) return NONE
    return this.change(this, this.nextJobLocked, mayQueue)
  }
  private nextJobLocked(mayQueue: boolean): number {
    const given = this.givenJob()
    if (given !== NONE) return given
    const queued = mayQueue ? this.queuedJob() : NONE
    const at = WORKER_BASE + this.worker * W.WORDS + W.State
    const state = this.words[at]
    // One that has not begun would count as idle from then on. And the page marks a Worker before it ends it.
    if (queued === NONE || state === WorkerState.Off || state === WorkerState.Dead) return NONE
    const row = PROC_BASE + queued * P.WORDS
    this.set(row + P.State, ProcState.Running)
    this.set(row + P.Worker, this.worker)
    this.set(G.Queued, this.words[G.Queued]! - 1)
    if (state === WorkerState.Idle) this.set(at, WorkerState.Busy)
    return queued
  }
  private givenJob(): number {
    return this.findJob((row) => this.words[row + P.State] === ProcState.Running && this.words[row + P.Worker] === this.worker)
  }
  /** The one that has waited longest, and the first of those that have waited equally long. */
  private queuedJob(): number {
    const { words } = this
    if (words[G.Queued] === 0) return NONE
    // For all of them. With a later time for each, the last would seem to have waited longest.
    const now = clock()
    let best = NONE
    let longest = -1
    for (let slot = 0, end = this.procHigh; slot < end; slot++) {
      const row = rowOf(slot)
      if (words[row + P.State] !== ProcState.Ready || !this.canStart(row, this.worker)) continue
      const waited = this.queueTime(slot, now)
      if (waited <= longest) continue
      best = slot
      longest = waited
    }
    return best
  }
  private canStart(row: number, worker: number): boolean {
    const kind = this.words[row + P.Job]!
    return this.knows(this.words[row + P.JobModule]!, kind, worker) && this.hasMemory(worker, this.memoryOfJob(row, kind, this.words[row + P.JobFrom]!))
  }
  /** A thread joins its process. A fork needs its own memory or a kept one that was already made. */
  private memoryOfJob(row: number, kind: Job, from: number): number {
    if (kind === Job.Thread) return from
    if (kind !== Job.Resume && kind !== Job.ResumeWhole) return NONE
    const memory = this.words[row + P.Memory]! - 1
    if (memory !== NONE) return memory
    const kept = this.words[row + P.KeptMemory]! - 1
    return kept !== NONE && this.words[MEMORY_BASE + kept * M.WORDS + M.Size] !== 0 ? kept : NONE
  }
  private findJob(wanted: (row: number) => boolean): number {
    for (let slot = 0, end = this.procHigh; slot < end; slot++) {
      const row = PROC_BASE + slot * P.WORDS
      if (this.words[row + P.Job] !== Job.None && wanted(row)) return slot
    }
    return NONE
  }

  /** Says whether other Workers may give this one something to do. Only a hint, so it takes no lock. */
  setIdle(idle: boolean): void {
    if (this.core?.setIdle(idle)) return
    const row = WORKER_BASE + this.worker * W.WORDS
    if (idle) this.words[row + W.Used] = Atomics.add(this.words, G.Uses, 1) + 1
    const from = idle ? WorkerState.Busy : WorkerState.Idle
    // A Worker that was told to stop is `Dead`, and stays it.
    Atomics.compareExchange(this.words, row + W.State, from, idle ? WorkerState.Idle : WorkerState.Busy)
  }
  /** The page: only this start of the Worker may touch the tables from now on, or none with `NO_BIRTH`. */
  allow(worker: number, birth: number): void {
    if (!this.core?.allow(worker, birth)) Atomics.store(this.words, WORKER_BASE + worker * W.WORDS + W.Birth, birth)
  }
  /** The Worker asks this once it has its Web Lock. If the page says no later, it sees that lock taken and waits for it. */
  isAllowed(birth: number): boolean {
    return Atomics.load(this.words, WORKER_BASE + this.worker * W.WORDS + W.Birth) === birth
  }
  /** This Worker is ready for programs, unless it was told to stop while it started. */
  begin(): void {
    if (!this.core?.beReady()) Atomics.compareExchange(this.words, WORKER_BASE + this.worker * W.WORDS + W.State, WorkerState.Off, WorkerState.Idle)
  }
  /**
   * The stamp of when `worker` last had something to do, or -1 when it has something now or a process that waits. The page
   * asks, to end those that it does not need any more.
   */
  restingSince(worker: number): number {
    const row = WORKER_BASE + worker * W.WORDS
    const rests = Atomics.load(this.words, row + W.State) === WorkerState.Idle && this.words[row + W.Load] === 0
    return rests ? this.words[row + W.Used]! : NONE
  }
  /**
   * The page: give `worker` nothing any more, if it has still not had anything to do since `stamp` and no process lives there,
   * such as one without a program that holds connections.
   */
  retire(worker: number, stamp: number): boolean {
    return this.core?.endResting(worker, stamp) ?? this.change(this, this.retireLocked, worker, stamp)
  }
  private retireLocked(worker: number, stamp: number): boolean {
    const rests = this.restingSince(worker) === stamp && !this.hasProcesses(worker)
    if (rests) this.set(WORKER_BASE + worker * W.WORDS + W.State, WorkerState.Dead)
    return rests
  }
  /** Whether processes live in `worker`, with a program or without. */
  private hasProcesses(worker: number): boolean {
    const { words } = this
    for (let row = PROC_BASE, end = rowOf(this.procHigh); row < end; row += P.WORDS)
      if (words[row + P.State] === ProcState.Running && words[row + P.Worker] === worker) return true
    return false
  }
  setLoad(processes: number): void {
    if (!this.core?.setLoad(processes)) this.words[WORKER_BASE + this.worker * W.WORDS + W.Load] = processes
  }

  private knows(module: number, kind: Job, worker = this.worker): boolean {
    // Any Worker can read a program from its file.
    if (module === NONE) return kind === Job.Exec || kind === Job.Begin
    return (this.words[knownAt(worker, module, kind)]! & (1 << (module % WORD_BITS))) !== 0
  }

  /** This Worker can take jobs of that kind for the module. */
  addModule(module: number, kind: Job): void {
    if (!this.core?.addProgram(module, kind)) this.change(this, this.addModuleLocked, module, knownAt(this.worker, module, kind))
  }
  private addModuleLocked(module: number, at: number): void {
    this.set(at, this.words[at]! | (1 << (module % WORD_BITS)))
  }

  takeJob(slot: number): JobRequest {
    const { words } = this
    const row = PROC_BASE + slot * P.WORDS
    const job = {
      kind: words[row + P.Job]!,
      module: words[row + P.JobModule]!,
      block: words[row + P.JobBlock]!,
      value: words[row + P.JobValue]!,
      bytes: words[row + P.JobBytes]!,
      arena: words[row + P.JobArena]!,
      from: words[row + P.JobFrom]!,
    }
    return job
  }

  /** The job's data has been copied out. */
  finishJob(slot: number): void {
    if (!this.core?.finishJob(slot)) this.change(this, this.finishJobLocked, rowOf(slot))
  }
  private finishJobLocked(row: number): void {
    const { words } = this
    this.free(words[row + P.JobBlock]!, Math.ceil(words[row + P.JobBytes]! / BLOCK_BYTES))
    this.set(row + P.Job, Job.None)
  }

  /** Drops close-on-exec descriptors and caught signals, as a successful exec does. */
  prepareExec(slot: number): void {
    if (!this.core?.prepareExec(slot)) this.change(this, this.beginExecLocked, slot)
  }
  private beginExecLocked(slot: number): void {
    this.prepareExecLocked(slot)
    this.settle(rowOf(slot))
  }
  private prepareExecLocked(slot: number): void {
    const row = PROC_BASE + slot * P.WORDS
    const high = this.words[row + P.FdHigh]!
    for (let fd = 0; fd < high; fd++)
      if (this.words[row + P.Fds + fd]! & FD_CLOEXEC) {
        this.closeLocked(slot, fd)
        this.savepoint()
      }
    this.set(row + P.Caught, 0)
    this.set(row + P.Critical, 0)
    this.set(row + P.Suspended, 0)
    this.set(row + P.Taken, 0)
    this.set(row + P.LastThread, 0)
    this.set(row + P.Executed, this.words[row + P.Executed]! + 1)
  }

  /**
   * Whether a process, or a thread of one, belongs to a background job. With job control the job has a process group that is not its
   * terminal's foreground group. Without it, POSIX has the shell ignore SIGINT for the job, and `exec` keeps that.
   */
  isBackground(slot: number): boolean {
    const home = this.proc(slot, P.Home)
    const terminal = this.proc(home, P.Terminal) - 1
    if (terminal >= 0 && this.terminalWord(terminal, T.Foreground) !== this.proc(home, P.Group)) return true
    return (this.proc(home, P.Ignored) & bitOf(Signal.INT)) !== 0
  }
  /** Whether no more process can start. */
  get isFull(): boolean {
    return this.freeSlot() === NONE || this.isAtLimit
  }
  get isAtLimit(): boolean {
    const { words } = this
    if (words[G.Over]) return true
    const limit = words[G.ProcessLimit]!
    if (limit === 0) return false
    let programs = 0
    for (let slot = 0, end = this.procHigh; slot < end; slot++) {
      const row = PROC_BASE + slot * P.WORDS
      const state = words[row + P.State]!
      if ((state === ProcState.Running && words[row + P.Worker] !== 0) || state === ProcState.Ready) programs++
    }
    return programs >= limit
  }
  /** Its parent will never ask for it. */
  forgetChild(slot: number): void {
    if (!this.core?.forgetChild(slot)) this.change(this, this.forgetChildLocked, slot)
  }
  private forgetChildLocked(slot: number): void {
    this.set(PROC_BASE + slot * P.WORDS + P.Parent, NONE)
  }

  /** The program of `slot` is over. With `THREAD_OVER` only a thread is, or else its whole process. */
  end(slot: number, status: number): void {
    if (slot < 0) throw new RangeError(`no process ${slot}`)
    const isUnplaced = this.core?.end(slot, status)
    if (isUnplaced === undefined) this.change(this, this.leaveLocked, slot, status)
    if (isUnplaced) this.demandWorker()
  }

  private endLocked(slot: number, status: number): void {
    const { words } = this
    const row = PROC_BASE + slot * P.WORDS
    this.unqueue(row)
    this.closeNoted(slot)
    const high = words[row + P.FdHigh]!
    for (let fd = 0; fd < high; fd++) {
      const file = (words[row + P.Fds + fd]! & FD_FILE) - 1
      if (file === NONE) continue
      if (this.staysOpen(row, file)) this.unlockKept(slot, file)
      else this.closeLocked(slot, fd)
      this.savepoint()
    }
    if (words[row + P.Cwd]) {
      this.dropFile(words[row + P.Cwd]! - 1)
      this.set(row + P.Cwd, 0)
      this.savepoint()
    }
    this.closeProgramLocked(row)
    this.savepoint()
    this.set(row + P.Job, Job.None)
    this.freeMemoryOf(slot)
    this.freeKeptOf(slot)
    // Blocks for a job, or reserved for one that was never handed over.
    this.retag(slot + 1, 0)
    this.savepoint()
    this.set(row + P.Status, status)
    leaveGroups(this, slot)
    release(this, row)
    if (words[row + P.Session] === words[row + P.Pid]) this.onLeaderEnd?.(slot)
    this.savepoint()
    const heir = heirOf(this, slot)
    for (let other = 0, end = this.procHigh; other < end; other++) {
      const at = PROC_BASE + other * P.WORDS
      if (words[at + P.State] === ProcState.Free || words[at + P.Parent] !== slot) continue
      this.set(at + P.Parent, other === heir ? NONE : heir)
      if (words[at + P.State] === ProcState.Zombie) this.tellParentOfEnd(other)
      this.savepoint()
    }
    leaveApp(this, slot)
    this.tellParentOfEnd(slot)
    afterEnd(this, slot, status)
  }
  /** A closing that Rust has begun, in a Worker that ended before it was through. */
  private closeNoted(slot: number): void {
    const row = rowOf(slot)
    const file = this.words[row + P.Closing]! - 1
    if (file === NONE) return
    if (this.words[G.Locks] !== 0) this.locks!.descriptorClosed(slot, file, this.inodeOf(file))
    this.dropKept(row + P.Closing)
  }
  private tellParentOfEnd(slot: number): void {
    const { words } = this
    const row = rowOf(slot)
    const parent = words[row + P.Parent]!
    if (parent === NONE) return this.vacate(slot)
    const parentRow = PROC_BASE + parent * P.WORDS
    this.set(parentRow + P.ChildPid, words[row + P.Pid]!)
    this.set(parentRow + P.ChildStatus, words[row + P.Status]!)
    this.set(row + P.Worker, NONE)
    const unwanted = words[parentRow + P.NoChildWait] !== 0 || (words[parentRow + P.Ignored]! & bitOf(Signal.CHLD)) !== 0
    if (unwanted) this.vacate(slot)
    else {
      this.set(row + P.State, ProcState.Zombie)
      tellOfLife(this, words[row + P.Pid]!, Life.Ended)
    }
    this.sendLocked(parent, Signal.CHLD)
    this.wakeThreads(parent)
  }

  /** The arguments of the program that another thread of this process has asked for: it needs them also when the first thread is gone. */
  private nextJobBlocks(row: number): Run {
    const { words } = this
    if (words[row + P.After] === Job.None) return NOTHING
    const first = words[row + P.JobBlock]!
    return { first, end: first + Math.ceil(words[row + P.JobBytes]! / BLOCK_BYTES) }
  }
  private retag(from: number, to: number, kept = NOTHING): void {
    const { words } = this
    let count = 0
    for (let block = 0; block < this.at.blocks; block++) {
      if (words[BLOCK_BASE + block] !== from || (block >= kept.first && block < kept.end)) continue
      this.set(BLOCK_BASE + block, to)
      count++
    }
    if (to === 0 && count > 0) this.set(G.Blocks, words[G.Blocks]! - count)
  }

  /** Collects a child: writes [pid, status] into `out`, or zeros when there is none yet. */
  wait(slot: number, which: WaitFor, id: number, hang: boolean, out: Int32Array, keep = false, events: number = WaitEvent.Ended): number {
    const how = (hang ? 0 : WaitHow.RETURNS) | (keep ? WaitHow.KEEPS : 0) | (events << WaitHow.EVENTS_SHIFT)
    const waited = this.core?.wait(slot, which, id, how)
    if (!waited) return this.change(this, this.waitLocked, slot, which, id, hang, out, keep, events)
    const { answer, value, status } = waited
    if (answer < 0 && answer !== Answer.NOT_YET) return answer
    out[0] = answer === Answer.NOT_YET ? 0 : value
    out[1] = status
    if (answer !== Answer.NOT_YET) return 0
    this.parkedAt = value
    return WOULD_BLOCK
  }
  private waitLocked(slot: number, which: WaitFor, id: number, hang: boolean, out: Int32Array, keep: boolean, events: number): number {
    const { words } = this
    const home = words[rowOf(slot) + P.Home]!
    const group = id || words[rowOf(home) + P.Group]!
    let children = 0
    for (let other = 0, end = this.procHigh; other < end; other++) {
      const row = PROC_BASE + other * P.WORDS
      const state = words[row + P.State]!
      if (state === ProcState.Free || words[row + P.Parent] !== home) continue
      if (which === WaitFor.Pid && words[row + P.Pid] !== id) continue
      if (which === WaitFor.Group && words[row + P.Group] !== group) continue
      children++
      if (state !== ProcState.Zombie) {
        if (this.tellNews(row, events, out, keep)) return 0
        continue
      }
      if (!(events & WaitEvent.Ended)) continue
      out[0] = words[row + P.Pid]!
      out[1] = words[row + P.Status]!
      if (keep) return 0
      const time = this.timeOf(other, true) + words[row + P.CpuChildren]!
      this.set(rowOf(home) + P.CpuChildren, words[rowOf(home) + P.CpuChildren]! + time)
      this.vacate(other)
      return 0
    }
    if (children === 0) return -Errno.CHILD
    out[0] = 0
    out[1] = 0
    if (!hang) return 0
    return this.block(slot)
  }

  /** Whether a child has stopped or gone on since its parent was last told. */
  private tellNews(row: number, events: number, out: Int32Array, keep: boolean): boolean {
    const { words } = this
    const news: ChildNews = words[row + P.News]!
    if (news === ChildNews.NONE || news === ChildNews.STOPPING || !(events & (news === ChildNews.STOPPED ? WaitEvent.Stopped : WaitEvent.Continued))) return false
    out[0] = words[row + P.Pid]!
    out[1] = news === ChildNews.STOPPED ? stoppedBy(words[row + P.NewsSignal]!) : CONTINUED
    if (!keep) this.set(row + P.News, ChildNews.NONE)
    return true
  }

  // Signals

  /** A fatal signal only marks the process. Its own Worker ends it at the next check. */
  sendLocked(home: number, signal: number): void {
    const { words } = this
    const row = rowOf(home)
    if (words[row + P.State] === ProcState.Zombie) return
    const bit = bitOf(signal)
    this.replaces(home, signal)
    if (words[row + P.After] !== Job.None) return this.sendToNext(home, signal)
    // As on Linux: the first thread takes it unless it blocks it, and then any other. If all do, it waits for one.
    let taker = home
    for (let slot = home; slot !== NONE; slot = this.nextThread(slot)) {
      if (words[rowOf(slot) + P.Blocked]! & bit) continue
      taker = slot
      break
    }
    const isAlone = !this.isBesideRust && words[row + P.Threads] === 0 && words[row + P.FirstLeft] === 0
    this.sendTo(taker, signal, row + (isAlone ? P.Pending : P.Shared))
  }
  /**
   * The threads of the process are leaving for its next program, and take no more signals. As on Linux: what the mask of that
   * program holds back waits for it, and all else does what it does without a handler.
   */
  private sendToNext(home: number, signal: number): void {
    const { words } = this
    const row = rowOf(home)
    const bit = bitOf(signal)
    if (words[row + P.AfterMask]! & bit & ~UNCATCHABLE) return this.set(row + P.Shared, words[row + P.Shared]! | bit)
    if (((words[row + P.Ignored]! | DISCARDED) & bit) === 0) this.actLocked(home, bit)
  }
  /** Going on takes back what would stop a process, and the other way round. Going on works even if the signal is blocked. */
  private replaces(home: number, signal: number): void {
    if (bitOf(signal) & STOPS) this.forget(home, bitOf(Signal.CONT))
    if (signal !== Signal.CONT) return
    this.forget(home, STOPS)
    resume(this, home)
  }
  private forget(home: number, signals: number): void {
    this.drop(rowOf(home) + P.Shared, signals)
    for (let slot = home; slot !== NONE; slot = this.nextThread(slot)) this.drop(rowOf(slot) + P.Pending, signals)
  }
  private drop(at: number, signals: number): void {
    const pending = this.words[at]!
    if (pending & signals) this.set(at, pending & ~signals)
  }
  /** Sends a signal through one thread, to be kept in `pending` if it cannot be handled now. */
  private sendTo(slot: number, signal: number, pending: number): void {
    const { words } = this
    const row = rowOf(slot)
    const home = rowOf(words[row + P.Home]!)
    const bit = bitOf(signal)
    const caught = (words[home + P.Caught]! & bit) !== 0
    const blocked = (words[row + P.Blocked]! & bit) !== 0 && signal !== Signal.KILL
    const dropped = ((words[home + P.Ignored]! | (caught ? 0 : DISCARDED)) & bit) !== 0
    if (dropped && !blocked) return
    this.wakes.push(row + P.Wake)
    if (signal === Signal.KILL) return this.actLocked(words[row + P.Home]!, bit)
    if (!caught && !blocked && words[row + P.Critical] === 0) return this.actLocked(words[row + P.Home]!, bit)
    this.set(pending, words[pending]! | bit)
    // A process changes its own mask without the lock, and then looks at what waits. One of us sees the other.
    Atomics.or(words, pending, 0)
    if (pending !== home + P.Shared) return this.settle(row)
    // Any thread may have let it in just now. While all hold it back, one may still wait for it, as in `sigwait`.
    for (let thread = words[row + P.Home]!; thread !== NONE; thread = this.nextThread(thread)) this.settle(rowOf(thread))
    if (Atomics.load(words, row + P.Blocked) & bit) this.wakeThreads(words[row + P.Home]!)
  }
  /** What the system does with signals that nobody handles: they end the process, or stop it. */
  private actLocked(home: number, signals: number): void {
    if (isSpared(this, home)) return
    if (signals & ~STOPS) this.killLocked(home, takenFirst(signals & ~STOPS))
    else if (signals) stop(this, home, lowest(signals))
  }
  /** A signal ends the whole process. The first one counts, and of those that find it stopped the one it would take first. */
  private killLocked(home: number, signal: number): void {
    const { words } = this
    const row = rowOf(home)
    // Its first thread may be the last that leaves for the next program. Then that one must not begin.
    if (words[row + P.Threads] !== 0 || words[row + P.FirstLeft] !== 0 || words[row + P.After] !== Job.None) {
      this.dismiss(home, signaled(signal), signal)
      return this.finishWhenLeft(home)
    }
    const first = words[row + P.Kill]!
    if (first === 0 || this.comesFirst(row, first, signal)) this.set(row + P.Kill, signal)
  }
  private comesFirst(row: number, first: number, signal: number): boolean {
    return signal === Signal.KILL || (this.words[row + P.Stopped] !== 0 && takenFirst(bitOf(first) | bitOf(signal)) === signal)
  }

  /** After a change of mask or disposition, a pending signal may now be fatal. */
  private settle(row: number): void {
    const { words } = this
    const home = rowOf(words[row + P.Home]!)
    // What waits now is for the next program, which has a mask of its own.
    if (words[home + P.After] !== Job.None) return
    const open = ~Atomics.load(words, row + P.Blocked) & ~words[home + P.Caught]!
    const free = (words[row + P.Pending]! | words[home + P.Shared]!) & open
    if (free === 0 || words[row + P.Critical]! > 0) return
    this.set(row + P.Pending, words[row + P.Pending]! & ~free)
    if (words[home + P.Shared]! & free) this.set(home + P.Shared, words[home + P.Shared]! & ~free)
    this.actLocked(words[row + P.Home]!, free & ~words[home + P.Ignored]! & ~DISCARDED)
  }

  /** Whether process `from` may send `signal` to the one in `row`. As on Linux: root may, others to what is theirs, and SIGCONT goes to the whole session. */
  maySignal(from: number, row: number, signal: number): boolean {
    if (from === NONE) return true
    const { words } = this
    const uid = words[rowOf(from) + P.Uid]!
    if (uid === ROOT_UID || uid === words[row + P.Uid]!) return true
    return signal === Signal.CONT && words[rowOf(from) + P.Session] === words[row + P.Session]
  }

  /** `from` is the process that asks. Without one it is the system. */
  kill(pid: number, signal: number, from = NONE): number {
    const sent = from === NONE ? this.core?.signalProcess(pid, signal) : this.core?.kill(from, pid, signal)
    return sent ?? this.change(this, this.sendToPid, pid, signal, from)
  }
  private sendToPid(pid: number, signal: number, from: number): number {
    const slot = this.find(pid)
    if (slot === NONE) return -Errno.SRCH
    if (!this.maySignal(from, rowOf(slot), signal)) return -Errno.PERM
    if (signal === Signal.CHLD) {
      this.set(rowOf(slot) + P.ChildPid, from === NONE ? 0 : this.proc(from, P.Pid))
      this.set(rowOf(slot) + P.ChildStatus, SENT)
    }
    if (signal > 0) this.sendLocked(slot, signal)
    return 0
  }

  killGroup(group: number, signal: number, from = NONE): number {
    const signaled = from === NONE ? this.core?.signalGroup(group, signal) : undefined
    return signaled ?? this.change(this, this.killGroupLocked, group, signal, from)
  }
  private killGroupLocked(group: number, signal: number, from: number): number {
    return signalGroup(this, group, signal, from)
  }
  /** `slot` begins as process number 1, see `first.ts`. */
  beFirst(slot: number): number {
    return this.core?.beFirst(slot) ?? this.change(this, beFirst, this, slot)
  }
  signalEverybody(signal: number, from: number): number {
    return this.change(this, signalEverybody, this, signal, from)
  }
  reboot(command: number): number {
    return this.core?.reboot(command) ?? this.change(this, reboot, this, command)
  }
  /** For the page, see `first.ts`. */
  forceStop(): void {
    if (this.core?.forceStop() === undefined) this.change(this, forceStop, this)
  }
  /** Kills all programs, whoever has started them. */
  endEverybody(): void {
    if (this.core?.endEverybody() === undefined) this.change(this, endEverybody, this)
  }
  setsid(slot: number): number {
    return this.change(this, this.setsidLocked, slot)
  }
  private setsidLocked(slot: number): number {
    return setsid(this, slot)
  }
  setpgid(caller: number, slot: number, group: number): number {
    return this.change(this, this.setpgidLocked, caller, slot, group)
  }
  private setpgidLocked(caller: number, slot: number, group: number): number {
    return setpgid(this, caller, slot, group)
  }
  /** Its process is stopped. Only going on changes that, or its end. */
  isStopped(slot: number): boolean {
    const kill = this.proc(slot, P.Kill)
    return kill !== Signal.KILL && kill !== LEAVING && this.proc(this.proc(slot, P.Home), P.Stopped) !== 0
  }
  /** It has to leave its program. When it is stopped, only once it goes on. */
  isEnding(slot: number): boolean {
    return this.proc(slot, P.Kill) !== 0 && !this.isStopped(slot)
  }

  /** What a process does with a signal, for all of its threads. */
  dispose(slot: number, signal: number, how: Disposition, noChildWait: boolean, noChildStop = false): number {
    const bit = bitOf(signal)
    if (signal < 1 || (signal > MAX_SIGNAL && signal !== Signal.CANCEL) || bit & UNCATCHABLE) return -Errno.INVAL
    return this.change(this, this.disposeLocked, slot, signal, how, noChildWait, noChildStop)
  }
  private disposeLocked(slot: number, signal: number, how: Disposition, noChildWait: boolean, noChildStop: boolean): number {
    const { words } = this
    const row = rowOf(slot)
    const bit = bitOf(signal)
    this.set(row + P.Caught, how === Disposition.Handle ? words[row + P.Caught]! | bit : words[row + P.Caught]! & ~bit)
    this.set(row + P.Ignored, how === Disposition.Ignore ? words[row + P.Ignored]! | bit : words[row + P.Ignored]! & ~bit)
    if (signal === Signal.CHLD) {
      this.set(row + P.NoChildWait, noChildWait ? 1 : 0)
      this.set(row + P.NoChildStop, noChildStop ? 1 : 0)
    }
    for (let thread = slot; thread !== NONE; thread = this.nextThread(thread)) this.settle(rowOf(thread))
    return 0
  }

  disposition(slot: number, signal: number): Disposition {
    if (this.proc(slot, P.Caught) & bitOf(signal)) return Disposition.Handle
    return this.proc(slot, P.Ignored) & bitOf(signal) ? Disposition.Ignore : Disposition.Default
  }

  /**
   * Signals are deferred while the depth is above zero. The end of such a part is where the handler of a signal begins that the
   * thread has taken. Answers false when the thread has to leave, and then no handler begins.
   */
  critical(slot: number, change: 1 | -1): boolean {
    return this.core?.critical(slot, change > 0) ?? this.change(this, this.criticalLocked, change, slot)
  }
  private criticalLocked(change: 1 | -1, slot: number): boolean {
    const row = rowOf(slot)
    this.set(row + P.Critical, Math.max(0, this.words[row + P.Critical]! + change))
    if (change < 0) this.settle(row)
    if (this.isEnding(slot)) return false
    if (change < 0) this.set(row + P.Taken, 0)
    return true
  }

  /**
   * Libc's dispatcher runs with signals deferred, so that a second one cannot come between the choice of a handler
   * and its mask. Libc ends that itself just before it calls the handler, but not when it found nothing to run.
   */
  endDispatch(slot: number): void {
    if (this.proc(slot, P.Critical) > 0) this.critical(slot, -1)
  }

  changeMask(slot: number, how: MaskChange, set: number): void {
    const row = PROC_BASE + slot * P.WORDS
    if (!this.core?.changeMask(slot, how, set)) this.change(this, this.changeMaskLocked, how, set, row)
  }
  private changeMaskLocked(how: MaskChange, set: number, row: number): void {
    const old = this.words[row + P.Blocked]!
    let next = set
    if (how === MaskChange.Block) next = old | set
    if (how === MaskChange.Unblock) next = old & ~set
    this.set(row + P.Blocked, next & ~UNCATCHABLE)
    this.settle(row)
    this.passOn(row, next & ~old)
  }
  /** As on Linux: what waits for the process and what this thread does not take any more is for another one, which may sleep. */
  private passOn(row: number, held: number): void {
    const home = this.words[row + P.Home]!
    if (this.words[rowOf(home) + P.Shared]! & held) this.wakeThreads(home)
  }

  /** Puts `set` in place of the mask until `endSuspend`, and answers WOULD_BLOCK. */
  suspend(slot: number, set: number | undefined): number {
    const row = PROC_BASE + slot * P.WORDS
    // Before the call, which may wake its own thread.
    const blocked = this.block(slot)
    return this.core?.suspend(slot, set) ? blocked : this.change(this, this.suspendLocked, slot, set, row)
  }
  private suspendLocked(slot: number, set: number | undefined, row: number): number {
    const { words } = this
    if (words[row + P.Suspended]) return this.block(slot)
    this.set(row + P.Suspended, 1)
    const old = words[row + P.Blocked]!
    this.set(row + P.SavedMask, old)
    if (set !== undefined) this.set(row + P.Blocked, set & ~UNCATCHABLE)
    this.settle(row)
    if (set !== undefined) this.passOn(row, set & ~old)
    return this.block(slot)
  }

  /** For a handler that runs meanwhile and may call `suspend` too. */
  setSuspended(slot: number, isSuspended: number, saved: number): void {
    const row = PROC_BASE + slot * P.WORDS
    if (!this.core?.setSuspended(slot, isSuspended, saved)) this.change(this, this.setSuspendedLocked, isSuspended, saved, row)
  }
  private setSuspendedLocked(isSuspended: number, saved: number, row: number): void {
    this.set(row + P.Suspended, isSuspended)
    this.set(row + P.SavedMask, saved)
  }

  endSuspend(slot: number): void {
    const row = PROC_BASE + slot * P.WORDS
    if (!this.core?.endSuspend(slot)) this.change(this, this.endSuspendLocked, row)
  }
  private endSuspendLocked(row: number): void {
    if (!this.words[row + P.Suspended]) return
    const old = this.words[row + P.Blocked]!
    const saved = this.words[row + P.SavedMask]!
    this.set(row + P.Suspended, 0)
    this.set(row + P.Blocked, saved)
    this.settle(row)
    this.passOn(row, saved & ~old)
  }

  /** The signals whose handlers are due, or will be when the process goes on after a stop. */
  private due(slot: number): number {
    const { words } = this
    const row = PROC_BASE + slot * P.WORDS
    const home = rowOf(words[row + P.Home]!)
    const pending = Atomics.load(words, row + P.Pending) | words[home + P.Shared]!
    if (pending === 0 || words[row + P.Critical] !== 0 || words[home + P.After] !== Job.None) return 0
    return pending & words[home + P.Caught]! & ~words[row + P.Blocked]!
  }
  /** The handler of one of these signals is due, one bit each. */
  isDue(slot: number, signals: number): boolean {
    return (this.due(slot) & signals) !== 0
  }
  deliverable(slot: number): boolean {
    return this.due(slot) !== 0 && this.proc(this.proc(slot, P.Home), P.Stopped) === 0
  }
  /**
   * Handlers are due, and `mask` lets none of their signals through. Or it is stopped, and runs its handlers when it goes on.
   * The signals come first here: a stop may come or go between the two looks, and what has come before must not be missed.
   */
  wouldHoldBack(slot: number, mask = ALL_SIGNALS): boolean {
    const due = this.due(slot)
    return (due !== 0 && (due & ~mask) === 0) || this.isStopped(slot)
  }
  /** Signals are deferred, and one waits that would run a handler, or stop or end the process. */
  isPutOff(slot: number): boolean {
    const { words } = this
    const row = PROC_BASE + slot * P.WORDS
    const pending = Atomics.load(words, row + P.Pending) | words[rowOf(words[row + P.Home]!) + P.Shared]!
    return words[row + P.Critical] !== 0 && (pending & ~words[row + P.Blocked]!) !== 0
  }

  /** Signals that wait for this thread or for its process. None while the threads leave, because then they wait for the next program. */
  waitingSignals(slot: number): number {
    if (this.proc(this.homeOf(slot), P.After) !== Job.None) return 0
    return this.proc(slot, P.Pending) | this.proc(this.homeOf(slot), P.Shared)
  }
  /** One of those has been told by other means than a handler. Part of an update. */
  takeSignal(slot: number, signal: number): void {
    const home = rowOf(this.homeOf(slot))
    const isOwn = (this.proc(slot, P.Pending) & bitOf(signal)) !== 0
    this.isFromThread = isOwn && this.words[home + P.Threads] !== 0
    this.drop(isOwn ? rowOf(slot) + P.Pending : home + P.Shared, bitOf(signal))
  }
  /** The last signal that was taken came from a thread of the same process. */
  isFromThread = false
  /** Takes the next signal whose handler is due, or answers 0. */
  claimSignal(slot: number): number {
    const row = PROC_BASE + slot * P.WORDS
    if (!this.core) return this.change(this, this.claimSignalLocked, row)
    const claimed = this.core.claimSignal(slot)
    if (claimed) this.isFromThread = claimed.isFromThread
    return claimed?.signal ?? 0
  }
  private claimSignalLocked(row: number): number {
    const { words } = this
    const home = rowOf(words[row + P.Home]!)
    if (words[home + P.After] !== Job.None) return 0
    const open = words[home + P.Caught]! & ~words[row + P.Blocked]!
    const own = words[row + P.Pending]! & open
    const due = own || words[home + P.Shared]! & open
    if (due === 0) {
      this.set(row + P.Taken, 0)
      return 0
    }
    const signal = lowest(due) || Signal.CANCEL
    const from = own ? row + P.Pending : home + P.Shared
    this.isFromThread = own !== 0 && words[home + P.Threads] !== 0
    this.set(from, words[from]! & ~bitOf(signal))
    this.set(row + P.Taken, this.isFromThread ? 0 : signal)
    return signal
  }
  /** The thread leaves, and has taken a signal for its process whose handler has not begun. The next program gets it, if there is one. */
  private giveBack(row: number, home: number): void {
    const { words } = this
    const taken = words[row + P.Taken]!
    if (taken === 0) return
    this.set(row + P.Taken, 0)
    if (words[home + P.After] !== Job.None) this.set(home + P.Shared, words[home + P.Shared]! | bitOf(taken))
  }

  // Threads

  /** The row of the process that a thread belongs to. */
  homeOf(slot: number): number {
    return this.proc(slot, P.Home)
  }
  /** The thread after `slot` in its process, or NONE. The first is the row of the process itself. */
  nextThread(slot: number): number {
    return this.words[rowOf(slot) + P.NextThread]! - 1
  }
  wakeThreads(home: number): void {
    for (let slot = home; slot !== NONE; slot = this.nextThread(slot)) this.wakes.push(rowOf(slot) + P.Wake)
  }
  /** Whether the process of `slot` has more than one thread. */
  hasThreads(slot: number): boolean {
    return this.proc(this.proc(slot, P.Home), P.Threads) !== 0
  }
  /** The row of a thread by its number inside the process of `slot`, or NONE. */
  threadOf(slot: number, thread: number): number {
    let at = this.proc(slot, P.Home)
    while (at !== NONE && this.proc(at, P.Thread) !== thread) at = this.nextThread(at)
    return at
  }

  /**
   * Another thread for the process of `caller`. An idle Worker gets it, or it waits in the queue. Answers its number. `version`
   * says which contents of the file `P.Program` the process runs, when that is where its program is.
   */
  spawnThread(caller: number, module: number, argument: number, version = 0n): number {
    return this.core?.spawnThread(caller, module, argument, version) ?? this.change(this, this.spawnThreadLocked, caller, module, argument, version)
  }
  /** The `version` that this thread was started with. */
  versionFor(slot: number): bigint {
    return nsAt(this.words, rowOf(slot) + P.Version)
  }
  private spawnThreadLocked(caller: number, module: number, argument: number, version: bigint): number {
    const { words } = this
    const own = rowOf(caller)
    const home = words[own + P.Home]!
    const row = rowOf(home)
    const slot = this.freeSlot()
    const threads = words[row + P.Threads]!
    if (slot === NONE || threads === MAX_THREADS || words[own + P.Kill] !== 0 || this.isAtLimit) return -Errno.AGAIN
    this.claim(slot, NONE, 0, ProcState.Running)
    this.commands.threadBorn(caller, slot)
    const at = rowOf(slot)
    const number = (words[row + P.LastThread]! || MAIN_THREAD) + 1
    words[at + P.Home] = home
    words[at + P.Thread] = number
    words[at + P.Blocked] = words[own + P.Blocked]!
    words[at + P.NextThread] = words[row + P.NextThread]!
    this.set(row + P.NextThread, slot + 1)
    this.set(row + P.Threads, threads + 1)
    this.set(row + P.LastThread, number)
    if (threads === 0 && words[row + P.Pending] !== 0) {
      // What was sent to the process while it had one thread is for any of them.
      this.set(row + P.Shared, words[row + P.Shared]! | words[row + P.Pending]!)
      this.set(row + P.Pending, 0)
    }
    putNs(words, at + P.Version, version)
    this.setJob(slot, { kind: Job.Thread, module, block: 0, value: argument, bytes: 0, arena: number, from: words[row + P.Memory]! - 1 })
    this.place(slot)
    return number
  }
  /** Finds nobody any more by the number of this thread, and sends it no signals. */
  hideThread(slot: number): void {
    this.change(this, this.hideThreadLocked, slot)
  }
  private hideThreadLocked(slot: number): void {
    const row = rowOf(slot)
    this.passOn(row, ~this.words[row + P.Blocked]!)
    this.set(row + P.Thread, 0)
    this.set(row + P.Blocked, ALL_SIGNALS)
    this.set(row + P.Pending, 0)
  }
  private dropThread(slot: number): void {
    const { words } = this
    const row = rowOf(slot)
    const home = words[row + P.Home]!
    passAlarmOn(this, slot)
    this.set(rowOf(home) + P.CpuPast, words[rowOf(home) + P.CpuPast]! + words[row + P.Cpu]!)
    let before = home
    for (let next = this.nextThread(home); next !== slot; next = this.nextThread(next)) {
      // Else it would look for ever, and nobody else would get the lock.
      if (next === NONE) throw new Error(`thread ${slot} is not in the list of process ${home}`)
      before = next
    }
    this.set(rowOf(before) + P.NextThread, words[row + P.NextThread]!)
    this.set(rowOf(home) + P.Threads, words[rowOf(home) + P.Threads]! - 1)
    this.unqueue(row)
    this.set(row + P.Job, Job.None)
    // Arguments that it reserved for a program, when the process ended first.
    this.retag(slot + 1, 0)
    this.vacate(slot)
  }

  /**
   * A thread has left its program. With `THREAD_OVER` the others go on. Any other status is the one its process ends
   * with, and then the others leave too. The process is over when the last one has, so nobody runs in its memory any more.
   */
  private leaveLocked(slot: number, status: number): void {
    const { words } = this
    const row = rowOf(slot)
    const home = words[row + P.Home]!
    const process = rowOf(home)
    this.releaseLocked(row)
    // Its call never came back to say so, and its process may go on with another program.
    this.locks?.stopWaiting(slot)
    this.onAway?.(slot)
    // Its next program may have to wait for the Worker of this thread, so with one it is written down that this thread has left.
    const isOver = slot === home && words[row + P.Threads] === 0 && words[row + P.After] === Job.None
    if (isOver) return this.finishLocked(home, words[row + P.Exit] ? words[row + P.Exit]! - 1 : status)
    this.giveBack(row, process)
    if (status !== THREAD_OVER) this.dismiss(home, status, LEAVING)
    this.stopWaiting(slot)
    this.set(row + P.Active, 0)
    this.passOn(row, ~words[row + P.Blocked]!)
    if (slot === home) this.leaveFirst(row, status)
    else this.dropThread(slot)
    // A `fork` may be waiting until this one runs no more.
    if (words[process + P.Still] !== 0) this.wakeThreads(home)
    this.finishWhenLeft(home)
    standsStill(this, home)
  }
  /** Whoever takes the last thread away ends the process, or lets it go on with its next program. */
  private finishWhenLeft(home: number): void {
    const { words } = this
    const row = rowOf(home)
    if (words[row + P.Threads] === 0 && words[row + P.FirstLeft] !== 0) this.finishLocked(home, words[row + P.Exit] ? words[row + P.Exit]! - 1 : 0)
  }
  /** The row stays, because it is also the one of the process. */
  private leaveFirst(row: number, status: number): void {
    this.set(row + P.FirstLeft, 1)
    this.set(row + P.Worker, NONE)
    passAlarmOn(this, (row - PROC_BASE) / P.WORDS)
    if (status !== THREAD_OVER) return
    this.set(row + P.Thread, 0)
    this.set(row + P.Blocked, ALL_SIGNALS)
  }
  /**
   * Tells all threads of a process to leave. The first reason counts. A signal still ends a process that was to run another
   * program, and one that is stopped takes the signals in their own order, see `killLocked`.
   */
  private dismiss(home: number, status: number, why: number): void {
    const { words } = this
    const row = rowOf(home)
    const counts = this.isReason(row, why)
    if (counts) this.set(row + P.Exit, status + 1)
    if (counts && why !== LEAVING) this.set(row + P.After, Job.None)
    for (let slot = home, next = NONE; slot !== NONE; slot = next) {
      next = this.nextThread(slot)
      const at = rowOf(slot)
      // Nobody has begun to run it.
      if (slot !== home && words[at + P.State] === ProcState.Ready) {
        this.dropThread(slot)
        continue
      }
      const before = words[at + P.Kill]!
      if (before === 0 || (counts && before !== LEAVING)) this.set(at + P.Kill, why)
      this.wakes.push(at + P.Wake)
    }
  }
  private isReason(row: number, why: number): boolean {
    const { words } = this
    const before = words[row + P.Exit]!
    if (before === 0) return true
    if (why === LEAVING) return false
    if (words[row + P.After] !== Job.None) return true
    const first = signalIn(before - 1)
    return first !== 0 && words[row + P.Stopped] !== 0 && this.comesFirst(row, first, why)
  }
  /** Nobody runs the program of this process any more. */
  private finishLocked(home: number, status: number): void {
    const { words } = this
    const row = rowOf(home)
    const after: Job = words[row + P.After]!
    // The Worker of the first thread may still write into this row, so its next program waits until `releaseRows`.
    if (after !== Job.None && words[row + P.HeldBy] !== 0) return
    // If this Worker is ended before it is through, whoever buries it goes on from here.
    this.set(row + P.Worker, this.worker)
    // What follows closes files. If the process has both ends of its terminal, that sends it a signal, which must not end it once more in the middle of this.
    this.set(row + P.FirstLeft, 0)
    if (after === Job.None) return this.endLocked(home, status)
    this.savepoint()
    this.prepareExecLocked(home)
    // Such a signal has ended it, so nothing follows.
    if (words[row + P.After] === Job.None) return this.endLocked(home, words[row + P.Exit]! - 1)
    this.freeMemoryOf(home)
    for (const field of [P.After, P.Exit, P.Kill, P.Pending]) this.set(row + field, 0)
    if (!this.isBesideRust) {
      this.set(row + P.Pending, words[row + P.Shared]!)
      this.set(row + P.Shared, 0)
    }
    this.set(row + P.Blocked, words[row + P.AfterMask]!)
    this.set(row + P.Thread, MAIN_THREAD)
    // What waited for a handler of the program before has none now.
    this.settle(row)
    this.set(row + P.Job, after)
    const only = words[row + P.AfterIn]! - 1
    if (only !== NONE) return this.placeIn(home, only)
    this.place(home)
    if (words[row + P.State] === ProcState.Ready) this.unplaced = true
  }
  /**
   * The process of `caller` goes on with another program as soon as all of its threads have left this one, in `worker` or in
   * any that can start it. `/proc` tells which one that is, unless it ends or another thread was first.
   */
  replace(caller: number, job: JobRequest, runs: Runs, worker = NONE): void {
    if (!this.core?.replace(caller, worker, job, runs)) this.change(this, this.replaceLocked, caller, job, runs, worker)
  }
  private replaceLocked(caller: number, job: JobRequest, runs: Runs, worker: number): void {
    const { words } = this
    const own = rowOf(caller)
    const home = words[own + P.Home]!
    const row = rowOf(home)
    // It ends, or another thread was first.
    if (words[own + P.Kill] !== 0) return
    this.setJob(home, job, caller)
    this.set(row + P.Job, Job.None)
    this.set(row + P.After, job.kind)
    this.set(row + P.AfterIn, worker + 1)
    this.set(row + P.AfterMask, words[own + P.Blocked]!)
    // The program goes on as this thread, so what waits for it alone goes with it. For all others it is lost.
    this.set(row + P.Shared, words[row + P.Shared]! | words[own + P.Pending]!)
    this.commands.runs(home, runs)
    this.dismiss(home, 0, LEAVING)
  }
  /** The process of `slot` runs that from now on, as `/proc` tells it. */
  runs(slot: number, runs: Runs): void {
    if (!this.core?.runs(slot, runs)) this.commands.runs(this.proc(slot, P.Home), runs)
  }
  /** How the process of `slot` ends, for a thread that was told to leave. */
  exitOf(slot: number): number {
    return this.proc(this.proc(slot, P.Home), P.Exit) - 1
  }

  /** Sends a signal to one thread of the caller's process. 0 only looks for it. */
  tell(caller: number, thread: number, signal: number): number {
    return this.core?.tell(caller, thread, signal) ?? this.change(this, this.tellLocked, caller, thread, signal)
  }
  private tellLocked(caller: number, thread: number, signal: number): number {
    const slot = this.threadOf(caller, thread)
    if (slot === NONE) return -Errno.SRCH
    if (signal === 0) return 0
    this.replaces(this.proc(slot, P.Home), signal)
    this.sendTo(slot, signal, rowOf(slot) + P.Pending)
    return 0
  }

  /**
   * Waits until another thread wakes `address`, or answers at once when `same` says that the value there has changed.
   * The waiter is counted before it looks, and a waker changes the value before it asks for the count. So one of the
   * two always sees the other, and a wake that nobody waits for takes no lock.
   */
  waitAt(slot: number, address: number, same: () => boolean, late: boolean): WaitResult | typeof WOULD_BLOCK {
    return this.change(this, this.waitAtLocked, slot, address, same, late)
  }
  private waitAtLocked(slot: number, address: number, same: () => boolean, late: boolean): WaitResult | typeof WOULD_BLOCK {
    const { words } = this
    const row = rowOf(slot)
    const home = rowOf(words[row + P.Home]!)
    const state: Futex = words[row + P.Futex]!
    if (state === Futex.Woken) {
      this.set(row + P.Futex, Futex.None)
      return WaitResult.Woken
    }
    if (state === Futex.None) {
      this.set(home + P.Turns, words[home + P.Turns]! + 1)
      this.set(row + P.FutexTurn, words[home + P.Turns]!)
      this.set(row + P.FutexAt, address | 0)
      this.set(row + P.Futex, Futex.Waiting)
      this.countWaiters(home, 1)
      if (!same()) {
        this.stopWaiting(slot)
        return WaitResult.Changed
      }
    }
    if (!late) return this.block(slot) as typeof WOULD_BLOCK
    this.stopWaiting(slot)
    return WaitResult.Late
  }
  private countWaiters(home: number, change: number): void {
    const count = this.words[home + P.Waiters]! + change
    this.set(home + P.Waiters, count)
    // Once more in the one order that all Workers agree on.
    Atomics.store(this.words, home + P.Waiters, count)
  }
  private stopWaiting(slot: number): void {
    const row = rowOf(slot)
    const state: Futex = this.words[row + P.Futex]!
    if (state === Futex.None) return
    if (state === Futex.Waiting) this.countWaiters(rowOf(this.words[row + P.Home]!), -1)
    this.set(row + P.Futex, Futex.None)
  }
  /**
   * The thread does not wait any more, although nobody woke it. Before a signal handler runs this comes first: the handler
   * may wait for something else, and a thread waits in one place. Answers whether the thread had been woken after all,
   * which `wakeAgain` gives back to the wait.
   */
  endWaitAt(slot: number): boolean {
    // No lock when it does not wait. Only the thread itself begins to.
    if (this.proc(slot, P.Futex) === Futex.None) return false
    return this.core?.endWaitAt(slot) ?? this.change(this, this.endWaitAtLocked, slot)
  }
  private endWaitAtLocked(slot: number): boolean {
    const wasWoken = this.words[rowOf(slot) + P.Futex] === Futex.Woken
    this.stopWaiting(slot)
    return wasWoken
  }
  wakeAgain(slot: number): void {
    if (!this.core?.wakeAgain(slot)) this.change(this, this.set, rowOf(slot) + P.Futex, Futex.Woken)
  }
  /** Wakes up to `count` threads that wait for `address`, the one that waits longest first. Answers how many. */
  wakeAt(caller: number, address: number, count: number): number {
    const home = this.proc(caller, P.Home)
    // In the one order that all Workers agree on, or a processor could read this before others see what the caller wrote.
    if (Atomics.load(this.words, rowOf(home) + P.Waiters) === 0) return 0
    return this.change(this, this.wakeAtLocked, address, count, home)
  }
  private wakeAtLocked(address: number, count: number, home: number): number {
    let woken = 0
    for (let slot = this.nextWaiter(home, address | 0); slot !== NONE && woken < count; slot = this.nextWaiter(home, address | 0)) {
      this.set(rowOf(slot) + P.Futex, Futex.Woken)
      this.countWaiters(rowOf(home), -1)
      this.wakes.push(rowOf(slot) + P.Wake)
      woken++
    }
    return woken
  }
  private nextWaiter(home: number, address: number): number {
    const { words } = this
    let found = NONE
    for (let slot = home; slot !== NONE; slot = this.nextThread(slot)) {
      const row = rowOf(slot)
      if (words[row + P.Futex] !== Futex.Waiting || words[row + P.FutexAt] !== address) continue
      if (found === NONE || ((words[row + P.FutexTurn]! - words[rowOf(found) + P.FutexTurn]!) | 0) < 0) found = slot
    }
    return found
  }

  /**
   * A thread has run for `units` of 0.01 ms in all, and this Worker for `moreMs` more. Its process has so many `pages` of memory,
   * unless it has none here. No lock: only the thread's own Worker says this, and not after it has handed the process over.
   */
  ran(slot: number, units: number, moreMs = 0, pages = NONE): void {
    this.ranMs = (this.ranMs === NONE ? this.ranIn(this.worker) : this.ranMs) + moreMs
    // Rounded up, so that no process has run for longer than all Workers together.
    const allMs = Math.ceil(this.ranMs)
    if (this.core?.ran(slot, allMs, units, pages)) return
    this.words[WORKER_BASE + this.worker * W.WORDS + W.Ran] = allMs
    this.setTime(slot, units)
    if (pages !== NONE) this.words[rowOf(this.homeOf(slot)) + P.Pages] = pages
  }
  private setTime(slot: number, units: number): void {
    this.words[rowOf(slot) + P.Cpu] = units
    const at = byteOf(slot, LongTime.Cpu)
    const before = this.bytes[at]!
    const steps = stepsOf(units, before)
    if (steps !== before) this.bytes[at] = steps
  }
  /** The same in milliseconds, for a program that asks. */
  runTime(slot: number, all: boolean): number {
    return this.core?.runTime(slot, all) ?? this.timeOf(slot, all) / TIME_UNITS
  }
  /** The time that a thread has run, or with `all` every thread of its process, in units of 0.01 ms. */
  timeOf(slot: number, all: boolean): number {
    if (!all) return this.longTime(slot, P.Cpu, LongTime.Cpu)
    const home = this.proc(slot, P.Home)
    let sum = this.longTime(home, P.CpuPast, LongTime.Past)
    for (let at = home; at !== NONE; at = this.nextThread(at)) sum += this.longTime(at, P.Cpu, LongTime.Cpu)
    return sum
  }
  /** The time of the children that the process of a thread has waited for, with that of their own children. */
  childrenTime(slot: number): number {
    return this.longTime(this.proc(slot, P.Home), P.CpuChildren, LongTime.Children)
  }
  private longTime(slot: number, field: P, which: LongTime): number {
    return longTime(this.proc(slot, field), this.bytes[byteOf(slot, which)]!)
  }
  /** Milliseconds for which programs have run in a Worker. */
  ranIn(worker: number): number {
    return this.words[WORKER_BASE + worker * W.WORDS + W.Ran]!
  }
  /**
   * What to tell as the machine's idle time, in ticks. Programs run by the clock on the wall, so with more Workers than
   * processors they can use more time than there was. Linux's idle time never goes back, and so this one stands still then.
   */
  idleTime(ticks: number): number {
    for (;;) {
      const told = Atomics.load(this.words, G.Idle)
      if (told >>> 0 >= ticks) return told >>> 0
      if (Atomics.compareExchange(this.words, G.Idle, told, ticks) === told) return ticks
    }
  }
  /** Says whether a thread runs code of its program. No lock: only the thread's own Worker writes it. */
  setRunning(slot: number, runs: boolean): void {
    if (!this.core?.setRunning(slot, runs)) Atomics.store(this.words, rowOf(slot) + P.Active, runs ? 1 : 0)
  }
  /** It sleeps from now on until its wake word is another than `seen`. No lock: only its own Worker writes it. */
  fallsAsleep(slot: number, seen: number): void {
    if (!this.core?.fallsAsleep(slot, seen)) this.words[rowOf(slot) + P.Asleep] = asleepAt(seen)
  }
  wakesUp(slot: number): void {
    if (!this.core?.wakesUp(slot)) this.words[rowOf(slot) + P.Asleep] = 0
  }
  /**
   * After `setRunning(…, false)`: whoever holds the threads of the process looks again. And the process may be one that was told to
   * stop, and this the last thread that ran.
   */
  stoodStill(slot: number): void {
    const home = this.homeOf(slot)
    const isStopping = this.proc(home, P.News) === ChildNews.STOPPING
    if ((!isStopping && !this.mustHold(home)) || this.core?.stoodStill(slot)) return
    this.tellHolder(slot, home)
    if (isStopping) this.change(this, this.stoodStillLocked, home)
  }
  private stoodStillLocked(home: number): void {
    standsStill(this, home)
  }
  /** Whether the threads of this process may not go on. */
  mustHold(home: number): boolean {
    return this.proc(home, P.Still) !== 0
  }
  /** Keeps all other threads of the process where they are. False when another one already does that. */
  holdThreads(caller: number): boolean {
    return this.core?.holdThreads(caller) ?? this.change(this, this.holdThreadsLocked, caller)
  }
  private holdThreadsLocked(caller: number): boolean {
    const { words } = this
    const home = words[rowOf(caller) + P.Home]!
    if (words[rowOf(home) + P.Still] !== 0) return false
    this.set(rowOf(home) + P.Still, caller + 1)
    Atomics.store(words, rowOf(home) + P.Still, caller + 1)
    return true
  }
  /** Whether they all stand still. Ask again after a wake. */
  areHeld(caller: number): boolean {
    this.parkedAt = this.proc(caller, P.Wake)
    for (let slot = this.proc(caller, P.Home); slot !== NONE; slot = this.nextThread(slot)) if (slot !== caller && this.proc(slot, P.Active) !== 0) return false
    return true
  }
  /** The holder itself waits for the others. */
  private tellHolder(slot: number, home: number): void {
    const holder = this.proc(home, P.Still) - 1
    if (holder !== NONE && holder !== slot) this.wakeProcess(holder)
  }
  /** Lets the other threads go on, when it was `caller` who held them. */
  releaseThreads(caller: number): void {
    if (!this.core?.releaseThreads(caller)) this.change(this, this.releaseThreadsLocked, caller)
  }
  private releaseThreadsLocked(caller: number): void {
    const home = this.words[rowOf(caller) + P.Home]!
    if (this.words[rowOf(home) + P.Still] !== caller + 1) return
    this.set(rowOf(home) + P.Still, 0)
    this.wakeThreads(home)
  }

  // Shared memories of programs

  private mark(at: number, worker: number, on: boolean): void {
    const word = at + (worker >>> 5)
    const bit = 1 << (worker % WORD_BITS)
    this.set(word, on ? this.words[word]! | bit : this.words[word]! & ~bit)
  }
  private hasMemory(worker: number, memory: number): boolean {
    return memory === NONE || (this.words[MEMORY_BASE + memory * M.WORDS + M.Known + (worker >>> 5)]! & (1 << (worker % WORD_BITS))) !== 0
  }
  /** That Worker has provably stopped, and writes nothing any more. */
  private forgetMemories(worker: number): void {
    for (let memory = 0; memory < MAX_MEMORIES; memory++) {
      const row = MEMORY_BASE + memory * M.WORDS
      if (this.words[row + M.State] === MemoryState.None) continue
      this.mark(row + M.Known, worker, false)
      this.mark(row + M.Lost, worker, false)
      this.savepoint()
    }
  }
  private freeMemoryOf(slot: number): void {
    const at = rowOf(slot) + P.Memory
    const memory = this.words[at]! - 1
    if (memory === NONE) return
    this.set(MEMORY_BASE + memory * M.WORDS + M.State, MemoryState.Free)
    this.set(at, 0)
  }
  /** The only place where what was kept goes back. The row of a memory that nobody has made is free again. */
  private freeKeptOf(slot: number): void {
    const at = rowOf(slot) + P.KeptMemory
    const memory = this.words[at]! - 1
    if (memory === NONE) return
    const row = MEMORY_BASE + memory * M.WORDS
    const size = this.words[row + M.Size]!
    this.set(row + M.State, size === 0 ? MemoryState.None : MemoryState.Free)
    this.set(row + M.Counts, size)
    this.set(at, 0)
  }
  /** The process of `slot` no longer runs a program in its memory. */
  releaseMemory(slot: number): void {
    if (!this.core?.releaseMemory(slot)) this.change(this, this.releaseMemoryLocked, slot)
  }
  private releaseMemoryLocked(slot: number): void {
    this.freeMemoryOf(this.words[rowOf(slot) + P.Home]!)
  }
  /**
   * Keeps for the process `slot` a memory in which it can have what it `needs`: one that nobody has, or a row for a new one. What was
   * kept for it before is changed instead. False when there is no `room` for that, and then nothing is changed.
   */
  keepMemory(slot: number, needs: MemoryNeeds, room: MemoryRoom): boolean {
    return this.core?.keepMemory(slot, needs, room) ?? this.change(this, this.keepMemoryLocked, slot, needs, room)
  }
  private keepMemoryLocked(slot: number, needs: MemoryNeeds, room: MemoryRoom): boolean {
    const { words } = this
    const homeSlot = words[rowOf(slot) + P.Home]!
    const home = rowOf(homeSlot)
    const before = words[home + P.KeptMemory]! - 1
    const memory = this.rowFor(needs, before)
    if (memory === NONE) return false
    const row = MEMORY_BASE + memory * M.WORDS
    const size = words[row + M.Size]!
    const maximum = size === 0 ? needs.most : words[row + M.Maximum]!
    const counts = Math.max(needs.pages, size) + needs.tables
    const isAnother = before !== NONE && before !== memory
    const had = words[row + M.Counts]! + (isAnother ? words[MEMORY_BASE + before * M.WORDS + M.Counts]! : 0)
    if (!this.mayBecome(memory, maximum, needs.spare)) return false
    return this.takeRoom(counts - had, room, () => {
      if (words[row + M.State] === MemoryState.None) for (let word = row + 1; word < row + M.WORDS; word++) this.set(word, 0)
      this.set(row + M.State, MemoryState.Kept)
      this.set(row + M.Maximum, maximum)
      this.set(row + M.Counts, counts)
      if (isAnother) this.freeKeptOf(homeSlot)
      this.set(home + P.KeptMemory, memory + 1)
    })
  }
  /**
   * A memory that is there is better than one that has to be made. So this is the one that was kept `before` if somebody has made that,
   * or the best of those that nobody has. One that is too small has to grow. Without any, the row from before or the first free one.
   */
  private rowFor({ useful, preferred, pages }: MemoryNeeds, before: number): number {
    const { words } = this
    if (before !== NONE && words[MEMORY_BASE + before * M.WORDS + M.Size] !== 0) return before
    let best = NONE
    let mostPoints = NONE
    let unused = NONE
    for (let memory = MAX_MEMORIES - 1; memory >= 0; memory--) {
      const row = MEMORY_BASE + memory * M.WORDS
      if (words[row + M.State] === MemoryState.None) unused = memory
      const isLost = words[row + M.Lost] !== 0 || words[row + M.Lost + 1] !== 0
      const isFree = words[row + M.State] === MemoryState.Free && !isLost && this.hasMemory(this.worker, memory)
      if (!isFree || !hasBit(useful, memory)) continue
      const size = words[row + M.Size]!
      const points = size < pages ? size : pages + (hasBit(preferred, memory) ? 1 : 0)
      if (points < mostPoints) continue
      best = memory
      mostPoints = points
    }
    if (best !== NONE) return best
    return before === NONE ? unused : before
  }
  /** Whether the page lets a memory become so large, beside what the others may become. */
  private mayBecome(memory: number, maximum: number, spare: number): boolean {
    const row = MEMORY_BASE + memory * M.WORDS
    const had = this.words[row + M.State] === MemoryState.None ? 0 : this.words[row + M.Maximum]! + spare
    const more = maximum + spare - had
    return more <= 0 || more <= this.memoryLeft(spare)
  }
  /**
   * `take`, which makes `more` pages count for shared memories, if there is `room` for them. Until that is over they count for this
   * Worker: whoever takes memory without the lock finds them there or in the table.
   */
  private takeRoom(more: number, room: MemoryRoom, take: () => void): boolean {
    if (more <= 0) {
      take()
      return true
    }
    if (this.sharedHeld() + more > room.shared) return false
    // Only a note of what it is now, so that nothing stays counted when this call is cut off.
    const at = WORKER_BASE + this.worker * W.WORDS + W.Pages
    this.set(at, this.words[at]!)
    if (!this.reserveMemory(more, room.all)) return false
    take()
    this.countMemory(-more)
    return true
  }
  /** This Worker has made the memory that is kept for the process `slot`, with so many pages. */
  madeMemory(slot: number, pages: number): void {
    if (!this.core?.madeMemory(slot, pages)) this.change(this, this.madeMemoryLocked, slot, pages)
  }
  private madeMemoryLocked(slot: number, pages: number): void {
    const memory = this.words[rowOf(this.words[rowOf(slot) + P.Home]!) + P.KeptMemory]! - 1
    if (memory === NONE) return
    const row = MEMORY_BASE + memory * M.WORDS
    this.set(row + M.Size, pages)
    this.mark(row + M.Known, this.worker, true)
  }
  /** The process `slot` begins or goes on in the memory that was kept for it. */
  useMemory(slot: number): void {
    if (!this.core?.useMemory(slot)) this.change(this, this.useMemoryLocked, slot)
  }
  private useMemoryLocked(slot: number): void {
    const home = rowOf(this.words[rowOf(slot) + P.Home]!)
    const memory = this.words[home + P.KeptMemory]! - 1
    if (memory === NONE) return
    const row = MEMORY_BASE + memory * M.WORDS
    this.set(home + P.Memory, memory + 1)
    this.set(home + P.KeptMemory, 0)
    this.set(row + M.State, MemoryState.Used)
    this.set(row + M.Counts, this.words[row + M.Size]!)
  }
  /** The process `slot` needs no longer what was kept for it. */
  giveUpMemory(slot: number): void {
    if (this.keptFor(slot) === NONE) return
    if (!this.core?.giveUpMemory(slot)) this.change(this, this.giveUpMemoryLocked, slot)
  }
  private giveUpMemoryLocked(slot: number): void {
    this.freeKeptOf(this.words[rowOf(slot) + P.Home]!)
  }
  /** What is kept for one process is for another one from now on, unless that has something already. */
  passKept(from: number, to: number): void {
    if (this.keptFor(from) === NONE || this.keptFor(to) !== NONE) return
    if (!this.core?.passKept(from, to)) this.change(this, this.passKeptLocked, from, to)
  }
  private passKeptLocked(from: number, to: number): void {
    this.set(rowOf(to) + P.KeptMemory, this.words[rowOf(from) + P.KeptMemory]!)
    this.set(rowOf(from) + P.KeptMemory, 0)
  }
  /** The memory that is kept for the process of `slot`, or NONE. */
  keptFor(slot: number): number {
    return this.proc(this.proc(slot, P.Home), P.KeptMemory) - 1
  }
  /** Count exactly what the engine will add, including other threads' pending growths in the limits. */
  countGrowth(memory: number, delta: number, limits: MemoryLimits): boolean {
    return this.core?.countGrowth(memory, delta, limits) ?? this.change(this, this.countGrowthLocked, memory, delta, limits)
  }
  private countGrowthLocked(memory: number, delta: number, limits: MemoryLimits): boolean {
    const row = MEMORY_BASE + memory * M.WORDS
    const size = this.words[row + M.Size]! + delta
    const had = this.words[row + M.Counts]!
    const counts = Math.max(size, had)
    const all = size > limits.small ? limits.pages - limits.spare : limits.pages
    return this.takeRoom(counts - had, { shared: limits.shared, all }, () => {
      this.set(row + M.Size, size)
      this.set(row + M.Counts, counts)
    })
  }
  /** The engine refused this growth. Leave other threads' pages and any reservation for a fork in place. */
  undoGrowth(memory: number, delta: number): void {
    if (!this.core?.undoGrowth(memory, delta)) this.change(this, this.undoGrowthLocked, memory, delta)
  }
  private undoGrowthLocked(memory: number, delta: number): void {
    const row = MEMORY_BASE + memory * M.WORDS
    const size = this.words[row + M.Size]! - delta
    this.set(row + M.Size, size)
    if (this.words[row + M.State] !== MemoryState.Kept) this.set(row + M.Counts, size)
  }
  /** How many pages all shared memories have, with what is kept for some. */
  sharedHeld(): number {
    let all = 0
    for (let at = MEMORY_BASE + M.Counts; at < QUEUE_BASE; at += M.WORDS) all += Atomics.load(this.words, at)
    return all
  }
  /** The same without what is kept. Nobody can give that up. */
  sharedMade(): number {
    let all = 0
    for (let at = MEMORY_BASE + M.Size; at < QUEUE_BASE; at += M.WORDS) all += Atomics.load(this.words, at)
    return all
  }
  /** How many pages the page lets shared memories become beside those that are there, of which each may get so many to `spare`. */
  memoryLeft(spare: number): number {
    const limit = Atomics.load(this.words, G.MemoryLimit) - 1
    if (limit === NONE) return Infinity
    let left = limit
    for (let row = MEMORY_BASE; row < QUEUE_BASE; row += M.WORDS) if (Atomics.load(this.words, row + M.State) !== MemoryState.None) left -= Atomics.load(this.words, row + M.Maximum) + spare
    return left
  }
  /** For the page: they may become so large together. */
  limitMemories(pages: number): void {
    Atomics.store(this.words, G.MemoryLimit, Math.max(0, Math.min(pages, MOST_LIMIT)) + 1)
  }
  /** What the table says of a memory. Another Worker may change it meanwhile. */
  memoryAt(memory: number): MemoryRow {
    const word = (at: M): number => Atomics.load(this.words, MEMORY_BASE + memory * M.WORDS + at)
    return { state: word(M.State), most: word(M.Maximum), size: word(M.Size), counts: word(M.Counts) }
  }
  /** This Worker has received that memory. */
  learnMemory(memory: number): void {
    if (!this.core?.learnMemory(memory)) this.change(this, this.learnMemoryLocked, memory)
  }
  private learnMemoryLocked(memory: number): void {
    this.mark(MEMORY_BASE + memory * M.WORDS + M.Known, this.worker, true)
  }
  /**
   * A child borrows the memory of its parent, which gets another one when it goes on, or gives it back. Whoever gets it needs no longer
   * what was kept for it.
   */
  passMemory(from: number, to: number): void {
    if (this.proc(from, P.Memory) === 0) return
    if (!this.core?.passMemory(from, to)) this.change(this, this.passMemoryLocked, from, to)
  }
  private passMemoryLocked(from: number, to: number): void {
    this.set(rowOf(to) + P.Memory, this.words[rowOf(from) + P.Memory]!)
    this.set(rowOf(from) + P.Memory, 0)
    this.freeKeptOf(to)
  }
  memoryOf(slot: number): number {
    return this.proc(this.proc(slot, P.Home), P.Memory) - 1
  }
  /** Where the size of the program in a memory is written. */
  memorySizeAt(memory: number): { readonly words: Int32Array; readonly at: number } {
    return { words: this.words, at: MEMORY_BASE + memory * M.WORDS + M.Pages }
  }
  memoryPages(memory: number): number {
    return Atomics.load(this.words, MEMORY_BASE + memory * M.WORDS + M.Pages)
  }
  setMemoryPages(memory: number, pages: number): void {
    if (!this.core?.setMemoryPages(memory, pages)) Atomics.store(this.words, MEMORY_BASE + memory * M.WORDS + M.Pages, pages)
  }
  /** Makes the program in a memory larger. `reserve` makes room for that many pages, or throws. Answers the old size, or -1. */
  growMemory(memory: number, delta: number, reserve: (pages: number) => void): number {
    const at = MEMORY_BASE + memory * M.WORDS
    for (;;) {
      const pages = this.memoryPages(memory)
      const wanted = pages + (delta >>> 0)
      if (wanted > this.words[at + M.Maximum]!) return -1
      try {
        reserve(wanted)
      } catch {
        return -1
      }
      if (this.core?.growMemory(memory, pages, wanted) ?? Atomics.compareExchange(this.words, at + M.Pages, pages, wanted) === pages) return pages
    }
  }

  // Waiting

  /** For a stopped process. Zero when it went on in this moment. */
  blockWhileStopped(slot: number): number {
    const blocked = this.block(slot)
    return this.isStopped(slot) ? blocked : 0
  }

  /** For a wait that only time or a signal ends. */
  blockUntil(slot: number): number {
    return this.block(slot)
  }

  block(slot: number): number {
    this.parkedAt = Atomics.load(this.words, PROC_BASE + slot * P.WORDS + P.Wake)
    return WOULD_BLOCK
  }

  /** Counts every wake-up for this Worker. */
  get workerWake(): number {
    return Atomics.load(this.words, WORKER_BASE + this.worker * W.WORDS + W.Wake)
  }
  get workerWakeAt(): number {
    return WORKER_BASE + this.worker * W.WORDS + W.Wake
  }

  /** Gives up what this Worker only keeps, once each time that another one had no memory. */
  helpStarving(): void {
    const { words, starved, exhausted } = this
    this.starved = Atomics.load(words, G.Starving)
    this.exhausted = Atomics.load(words, G.Exhausted)
    const isExhausted = this.exhausted !== exhausted
    if (isExhausted || this.starved !== starved) this.onStarving?.(isExhausted)
  }

  /** `slot` waits until the disk Worker has answered somebody. */
  waitForDisk(slot: number): number {
    return this.change(this, this.waitForDiskLocked, slot)
  }
  private waitForDiskLocked(slot: number): number {
    return this.waitOn(slot, G.DiskWait)
  }
  /** The disk Worker has answered. */
  wakeDiskWaiters(): void {
    for (let i = 0; i < this.at.maskWords; i++) if (Atomics.load(this.words, G.DiskWait + i) !== 0) return this.change(this, this.wakeWaiters, G.DiskWait)
  }

  /** The row of a process, or NONE. */
  find(pid: number): number {
    for (let slot = 0, end = this.procHigh; slot < end; slot++)
      if (this.proc(slot, P.State) !== ProcState.Free && this.proc(slot, P.Pid) === pid && this.proc(slot, P.Home) === slot) return slot
    return NONE
  }

  proc(slot: number, field: P): number {
    return Atomics.load(this.words, PROC_BASE + slot * P.WORDS + field)
  }

  setProc(slot: number, field: P, value: number): void {
    this.change(this, this.setProcLocked, slot, field, value)
  }
  private setProcLocked(slot: number, field: P, value: number): void {
    this.set(PROC_BASE + slot * P.WORDS + field, value)
  }

  // Descriptors

  addRef(file: number): void {
    const at = FILE_BASE + file * F.WORDS + F.Refs
    this.set(at, this.words[at]! + 1)
  }

  /** A free row, or NONE. Looking starts at a hint, which every successful change of these rows moves. */
  freeFile(slot: number): number {
    const { words } = this
    const end = this.isPage(slot) ? MAX_FILES : MAX_FILES - Kept.Files
    const hint = words[G.FileHint]!
    for (let i = 0; i < end; i++) {
      const file = (hint + i) % end
      if (words[FILE_BASE + file * F.WORDS + F.Kind] === FileKind.Free) return file
    }
    return NONE
  }
  /** Fills a free row that nobody refers to yet. Only its kind is noted for an undo. */
  private fillFile(file: number, kind: FileKind, object: number, aux: number, flags: number): void {
    const { words } = this
    const row = FILE_BASE + file * F.WORDS
    words[row + F.Refs] = 0
    words[row + F.Flags] = flags
    words[row + F.Target] = object
    words[row + F.Aux] = aux
    words[row + F.Mark] = 0
    this.set(row + F.Kind, kind)
    words[G.FileHint] = (file + 1) % MAX_FILES
  }
  /** `slot` is the process that gets it. */
  newFile(kind: FileKind, object: number, flags: number, slot = NONE): number {
    const file = this.freeFile(slot)
    if (file !== NONE) this.fillFile(file, kind, object, 0, flags)
    return file
  }
  /** For a new pipe or socket. */
  setMaker(file: number, slot: number): void {
    const { words } = this
    const [row, maker] = [FILE_BASE + file * F.WORDS, rowOf(slot)]
    words[row + F.Uid] = words[maker + P.Uid]!
    words[row + F.Gid] = words[maker + P.Gid]!
  }
  /** One end of a pipe, see `newPipe`. */
  newEnd(kind: FileKind.PipeRead | FileKind.PipeWrite, pipe: number, slot: number): number {
    const access = kind === FileKind.PipeRead ? Access.Read : Access.Write
    const file = this.newFile(kind, pipe, access << FILE_ACCESS, slot)
    if (file !== NONE) this.setMaker(file, slot)
    return file
  }

  private fdLimit(slot: number): number {
    return descriptorsIn(this.words[PROC_BASE + slot * P.WORDS + P.FileLimit]!)
  }

  private freeFd(slot: number, from: number): number {
    const base = PROC_BASE + slot * P.WORDS + P.Fds
    const limit = this.fdLimit(slot)
    for (let fd = from; fd < limit; fd++) if (!this.words[base + fd]) return fd
    return NONE
  }
  bind(slot: number, from: number, file: number, flags: number): number {
    const fd = this.freeFd(slot, from)
    if (fd === NONE) return -Errno.MFILE
    this.setFd(slot, fd, (file + 1) | flags)
    this.addRef(file)
    return fd
  }
  private setFd(slot: number, fd: number, word: number): void {
    const row = PROC_BASE + slot * P.WORDS
    if (fd >= this.words[row + P.FdHigh]!) this.set(row + P.FdHigh, fd + 1)
    this.set(row + P.Fds + fd, word)
  }

  /** All descriptors of a process are below this one. */
  fdHigh(slot: number): number {
    return this.words[PROC_BASE + slot * P.WORDS + P.FdHigh]!
  }
  /** The description behind a descriptor, or -1. */
  file(slot: number, fd: number): number {
    if (fd < 0 || fd >= MAX_FDS) return NONE
    return (this.words[PROC_BASE + slot * P.WORDS + P.Fds + fd]! & FD_FILE) - 1
  }

  fdWord(slot: number, fd: number): number {
    if (fd < 0 || fd >= MAX_FDS) return 0
    return this.words[PROC_BASE + slot * P.WORDS + P.Fds + fd]!
  }

  fileWord(file: number, field: F): number {
    return this.words[FILE_BASE + file * F.WORDS + field]!
  }

  /** Inside a change of the store that opens a file: the free descriptor `fd` leads to `file`, a free row, from now on. */
  openAs(slot: number, fd: number, file: number, kind: FileKind, object: number, aux: number, flags: number, fdFlags: number): void {
    this.fillFile(file, kind, object, aux, flags)
    this.addRef(file)
    this.setFd(slot, fd, (file + 1) | fdFlags)
  }
  /** Inside a change of the store that has opened a directory: `slot` works there from now on. `file` is a free row. */
  workIn(slot: number, file: number, handle: number): void {
    this.fillFile(file, FileKind.Directory, handle, 0, Access.Read << FILE_ACCESS)
    this.addRef(file)
    const at = PROC_BASE + slot * P.WORDS + P.Cwd
    const old = this.words[at]!
    this.set(at, file + 1)
    if (old) this.dropFile(old - 1)
  }
  /**
   * Inside a change of the store that has opened a program: the call of the thread `slot` keeps it like any other file that
   * it uses, until a job of that thread takes it over. `file` is a free row.
   */
  keepProgram(slot: number, file: number, handle: number): void {
    const at = rowOf(slot) + P.Uses
    if (this.words[at] !== 0) throw new Error("a call that starts a program uses another open file")
    this.fillFile(file, FileKind.Regular, handle, 0, 0)
    this.addRef(file)
    this.set(at, file + 1)
  }
  /** The program of `slot` has been read. */
  closeProgram(slot: number): void {
    if (!this.core?.closeProgram(slot)) this.change(this, this.closeProgramLocked, rowOf(slot))
  }
  private closeProgramLocked(row: number): void {
    const file = this.words[row + P.Program]! - 1
    if (file === NONE) return
    this.set(row + P.Program, 0)
    this.dropFile(file)
  }
  /** An image file that was opened for writing has bytes of its own now. */
  dup(slot: number, fd: number, target: number, exact: boolean, cloexec: boolean): number {
    return this.core?.dup(slot, fd, target, exact, cloexec) ?? this.change(this, this.dupLocked, slot, fd, target, exact, cloexec)
  }
  private dupLocked(slot: number, fd: number, target: number, exact: boolean, cloexec: boolean): number {
    const file = this.file(slot, fd)
    if (file < 0) return -Errno.BADF
    const flags = cloexec ? FD_CLOEXEC : 0
    if (target < 0 || target >= this.fdLimit(slot)) return exact ? -Errno.BADF : -Errno.INVAL
    if (!exact) return this.bind(slot, target, file, flags)
    if (target === fd) return -Errno.INVAL
    this.addRef(file)
    if (this.fdWord(slot, target) === 0) this.setFd(slot, target, (file + 1) | flags)
    else this.closeLocked(slot, target, (file + 1) | flags)
    return target
  }

  setCloexec(slot: number, fd: number, on: boolean): number {
    return this.change(this, this.setCloexecLocked, slot, fd, on)
  }
  private setCloexecLocked(slot: number, fd: number, on: boolean): number {
    const at = PROC_BASE + slot * P.WORDS + P.Fds + fd
    const word = this.words[at]!
    if (!word) return -Errno.BADF
    if (word & FD_PREOPEN) return 0
    this.set(at, on ? word | FD_CLOEXEC : word & ~FD_CLOEXEC)
    return 0
  }

  /**
   * Keeps the open file behind `fd` for a call of the thread `slot`, whoever closes the descriptor meanwhile, or the working
   * directory when that is `AT_CWD`. Answers its row, or `NONE`. A call uses two at most.
   */
  useFile(slot: number, fd: number): number {
    return this.change(this, this.useFileLocked, slot, fd)
  }
  private useFileLocked(slot: number, fd: number): number {
    const row = rowOf(slot)
    const home = this.words[row + P.Home]!
    const file = fd === AT_CWD ? this.proc(home, P.Cwd) - 1 : this.file(home, fd)
    if (file === NONE) return NONE
    const at = row + (this.words[row + P.Uses] === 0 ? P.Uses : P.UsesToo)
    if (this.words[at] !== 0) throw new Error("a call uses three open files")
    this.addRef(file)
    this.set(at, file + 1)
    return file
  }
  /** The call is over. What nobody has any more closes now. */
  releaseFiles(slot: number): void {
    if (!this.core?.releaseFiles(slot)) this.change(this, this.releaseLocked, rowOf(slot))
  }
  private releaseLocked(row: number): void {
    for (const use of [P.Uses, P.UsesToo]) {
      const file = this.words[row + use]! - 1
      if (file === NONE || this.staysOpen(row, file)) continue
      this.set(row + use, 0)
      this.dropFile(file)
    }
  }
  /** What tells an open file from all others, also from one that has its row later. */
  markFile(file: number): number {
    return this.change(this, this.markLocked, FILE_BASE + file * F.WORDS + F.Mark)
  }
  private markLocked(at: number): number {
    if (this.words[at] !== 0) return this.words[at]!
    this.set(G.Marks, this.words[G.Marks]! + 1)
    this.set(at, this.words[G.Marks]!)
    return this.words[at]!
  }

  close(slot: number, fd: number): number {
    return this.core?.close(slot, fd) ?? this.change(this, this.closeOpen, slot, fd)
  }
  private closeOpen(slot: number, fd: number): number {
    if (this.file(slot, fd) < 0) return -Errno.BADF
    this.closeLocked(slot, fd)
    return 0
  }

  /**
   * Inside a change. `next` is in its place from the first step on. Until the file loses its holder, the row says that it is still to be
   * closed.
   */
  closeLocked(slot: number, fd: number, next = 0): void {
    const row = rowOf(slot)
    const at = row + P.Fds + fd
    const file = (this.words[at]! & FD_FILE) - 1
    this.set(at, next)
    if (this.words[G.Locks] !== 0) {
      this.set(row + P.Closing, file + 1)
      this.locks!.descriptorClosed(slot, file, this.inodeOf(file))
      this.set(row + P.Closing, 0)
    }
    this.dropFile(file)
  }
  /** The handle in the file store, or 0 for what is not there. */
  handleOf(file: number): number {
    const kind: FileKind = this.fileWord(file, F.Kind)
    if (isStored(kind)) return this.fileWord(file, F.Target)
    return this.types[kind]?.handleOf?.(file) ?? 0
  }
  /** The number by which locks know a file, or 0 for what is not one. Inside a change. */
  inodeOf(file: number): number {
    const type = this.types[this.fileWord(file, F.Kind)]
    if (type?.inodeOf) return type.inodeOf(file)
    const handle = this.handleOf(file)
    return handle === 0 ? 0 : this.handles!.inodeOf(handle)
  }

  dropFile(file: number): void {
    const at = FILE_BASE + file * F.WORDS + F.Refs
    const refs = this.words[at]! - 1
    this.set(at, refs)
    if (refs === 0) return this.closeFile(file)
    // Perhaps only ended programs still have it, whose Worker isn't gone yet. Its locks don't wait for that.
    if (this.words[G.Locks] !== 0 && this.isOnlyKept(NONE, file)) this.locks!.closed(file, this.inodeOf(file))
  }
  /** What has long work here may take it in steps, with a `savepoint` after each: `finishClosed` does the rest. */
  private closeFile(file: number): void {
    const { words } = this
    const row = FILE_BASE + file * F.WORDS
    const kind: FileKind = words[row + F.Kind]!
    if (words[row + F.Watches] !== 0) this.onWatchedClosed!(file)
    if (words[G.Locks] !== 0) this.locks!.closed(file, this.inodeOf(file))
    const handle = this.handleOf(file)
    if (kind >= FIRST_ADDED_KIND) this.types[kind]!.closed(file)
    if (kind === FileKind.Computed && words[row + F.Aux]! > 0) this.free(words[row + F.Aux]! - 1, 1)
    this.set(row + F.Kind, FileKind.Free)
    words[G.FileHint] = file
    if (handle !== 0) this.handles!.release(handle)
    if (kind === FileKind.PipeRead || kind === FileKind.PipeWrite) this.closeEnd(words[row + F.Target]!, kind)
  }

  /** Whoever ended in the middle of closing a file left its row without a descriptor. */
  private finishClosed(): void {
    for (let file = 0; file < MAX_FILES; file++) {
      const row = FILE_BASE + file * F.WORDS
      if (this.words[row + F.Kind] === FileKind.Free || this.words[row + F.Refs] !== 0) continue
      this.closeFile(file)
      this.savepoint()
    }
  }

  // Pipes

  pipe(slot: number, cloexec: boolean): readonly [number, number] | number {
    return this.change(this, this.pipeLocked, slot, cloexec)
  }
  private pipeLocked(slot: number, cloexec: boolean): readonly [number, number] | number {
    const pipe = this.newPipe(slot)
    if (pipe === NONE) return -Errno.NFILE
    const flags = cloexec ? FD_CLOEXEC : 0
    const ends = [this.newEnd(FileKind.PipeRead, pipe, slot), this.newEnd(FileKind.PipeWrite, pipe, slot)]
    const read = ends.includes(NONE) ? -Errno.NFILE : this.bind(slot, 0, ends[0]!, flags)
    const write = read < 0 ? read : this.bind(slot, 0, ends[1]!, flags)
    if (write >= 0) return [read, write] as const
    // Take everything back.
    this.undoAll()
    return write
  }
  /**
   * So many pipes for the page, all or none. If a command took them one by one, many at once could each get a first one, and then
   * nobody would find the rest.
   */
  pipes(slot: number, count: number): readonly PipePair[] | number {
    return this.core?.pipes(slot, count) ?? this.change(this, this.pipesLocked, slot, count)
  }
  private pipesLocked(slot: number, count: number): readonly PipePair[] | number {
    const made: PipePair[] = []
    while (made.length < count) {
      const pair = this.pipeLocked(slot, true)
      // It has taken back those before it too.
      if (typeof pair === "number") return pair
      made.push(pair)
    }
    return made
  }
  /** A ring with a reader and a writer, which whoever asked for it closes one by one with `closeEnd`. `slot` as for `newFile`. */
  newPipe(slot = NONE): number {
    const { words } = this
    const hint = words[G.PipeHint]!
    const { pipes } = this.at
    const end = this.isPage(slot) ? pipes : pipes - Kept.Pipes
    for (let i = 0; i < end; i++) {
      const pipe = (hint + i) % end
      const row = PIPE_BASE + pipe * I.WORDS
      if (words[row + I.State]) continue
      words.fill(0, row + 1, row + I.WORDS)
      words[row + I.Block] = NONE
      words[row + I.Bytes] = SMALL_PIPE_BYTES
      words[row + I.Readers] = 1
      words[row + I.Writers] = 1
      this.set(row + I.State, 1)
      words[G.PipeHint] = (pipe + 1) % pipes
      return pipe
    }
    return NONE
  }
  /** Where the bytes of a pipe begin. */
  ringOf(pipe: number): number {
    const block = this.words[PIPE_BASE + pipe * I.WORDS + I.Block]!
    return block === NONE ? this.at.ringBytes + pipe * SMALL_PIPE_BYTES : this.blockAt(block)
  }
  /** Gives a pipe a block in place of its small ring, if it has none and there is one. */
  grow(pipe: number): boolean {
    const { words, bytes } = this
    const row = PIPE_BASE + pipe * I.WORDS
    if (words[row + I.Block] !== NONE || !this.hasSpareBlock()) return false
    const block = this.allocate(1, PIPE_TAG + pipe)
    if (block === NONE) return false
    const [from, to] = [this.at.ringBytes + pipe * SMALL_PIPE_BYTES, this.blockAt(block)]
    // Its bytes keep their places in the stream, which may go around the end of the small ring.
    const head = words[row + I.Head]!
    for (let at = words[row + I.Tail]!; at !== head; ) {
      const inSmall = at & (SMALL_PIPE_BYTES - 1)
      const count = Math.min((head - at) | 0, SMALL_PIPE_BYTES - inSmall)
      bytes.copyWithin(to + (at & (BLOCK_BYTES - 1)), from + inSmall, from + inSmall + count)
      at = (at + count) | 0
    }
    this.set(row + I.Block, block)
    this.set(row + I.Bytes, BLOCK_BYTES)
    // Whoever waited for room has it now.
    if (words[row + I.Need] !== 0) this.wakeWaiters(row + I.WriteWait)
    this.set(row + I.Need, 0)
    return true
  }
  /** Whether a pipe takes a small write as a whole. */
  hasRoom(pipe: number): boolean {
    const row = PIPE_BASE + pipe * I.WORDS
    if (this.words[row + I.Bytes]! - this.held(pipe) >= PIPE_BUF) return true
    return this.words[row + I.Block] === NONE && this.hasSpareBlock()
  }

  closeEnd(pipe: number, kind: FileKind): void {
    const { words } = this
    const row = PIPE_BASE + pipe * I.WORDS
    const at = row + (kind === FileKind.PipeRead ? I.Readers : I.Writers)
    this.set(at, words[at]! - 1)
    if (words[at]! > 0) return
    this.wakeWaiters(row + (kind === FileKind.PipeRead ? I.WriteWait : I.ReadWait))
    if (words[row + I.Readers]! + words[row + I.Writers]! > 0) return
    if (words[row + I.Block] !== NONE) this.free(words[row + I.Block]!, 1)
    this.set(row + I.State, 0)
    words[G.PipeHint] = pipe
  }

  wakeWaiters(at: number): void {
    for (let part = 0; part < this.at.maskWords; part++) {
      let mask = this.words[at + part]!
      if (mask === 0) continue
      this.set(at + part, 0)
      while (mask !== 0) {
        const bit = 31 - Math.clz32(mask)
        mask &= ~(1 << bit)
        this.wakes.push(PROC_BASE + (part * WORD_BITS + bit) * P.WORDS + P.Wake)
      }
    }
    if (this.words[at + MASK_WORDS] !== 0) this.onWatched!(at)
  }

  waitOn(slot: number, at: number): number {
    const word = at + (slot >>> 5)
    this.set(word, this.words[word]! | (1 << (slot % WORD_BITS)))
    return this.block(slot)
  }

  /**
   * Sets `revents` of each entry and counts the ready ones, or answers WOULD_BLOCK if there are none. With `now` it
   * answers 0 then, and `hears` says that the process wants its wake word to move all the same when one gets ready.
   */
  poll(slot: number, entries: readonly PollRequest[], now: boolean, hears = false): number {
    return this.change(this, this.pollLocked, slot, entries, now, hears)
  }
  /** Every change that calls `readiness` begins with this. */
  beginAsking(): void {
    this.soonest = Infinity
    this.asking++
  }
  private pollLocked(slot: number, entries: readonly PollRequest[], now: boolean, hears: boolean): number {
    const home = this.words[rowOf(slot) + P.Home]!
    let ready = 0
    this.beginAsking()
    for (const entry of entries) {
      entry.revents = this.readiness(this.file(home, entry.fd), entry.want, slot)
      if (entry.revents !== 0) ready++
    }
    if (ready > 0 || (now && !hears)) return ready
    const wait = (list: number): void => void this.waitOn(slot, list)
    for (const { fd, want } of entries) this.watch(this.file(home, fd), want, wait)
    return now ? 0 : this.block(slot)
  }

  readiness(file: number, want: number, slot: number): number {
    if (file < 0) return Ready.Invalid
    const read = want & Access.Read ? Ready.In : 0
    const write = want & Access.Write ? Ready.Out : 0
    const kind: FileKind = this.fileWord(file, F.Kind)
    if (kind >= FIRST_ADDED_KIND) return this.types[kind]!.readiness(file, want, slot)
    if (kind === FileKind.Terminal) return write | (this.held(this.terminalWord(this.fileWord(file, F.Target), T.Input)) > 0 ? read : 0)
    if (kind !== FileKind.PipeRead && kind !== FileKind.PipeWrite) return read | write
    const { words } = this
    const pipe = this.fileWord(file, F.Target)
    const row = PIPE_BASE + pipe * I.WORDS
    if (kind === FileKind.PipeRead) {
      const available = read && this.readable(pipe) > 0
      return (available ? read : 0) | (words[row + I.Writers] === 0 ? Ready.Hup : 0)
    }
    return (this.hasRoom(pipe) ? write : 0) | (words[row + I.Readers] === 0 ? Ready.Err : 0)
  }

  /** Bytes in a pipe. */
  held(pipe: number): number {
    const row = PIPE_BASE + pipe * I.WORDS
    return (this.words[row + I.Head]! - this.words[row + I.Tail]!) | 0
  }

  /** Calls `on` with every list that is woken when the file's readiness may have changed. */
  watch(file: number, want: number, on: (list: number) => void): void {
    if (file < 0) return
    const kind: FileKind = this.fileWord(file, F.Kind)
    if (kind >= FIRST_ADDED_KIND) return this.types[kind]!.watch(file, want, on)
    const object = this.fileWord(file, F.Target)
    if (kind === FileKind.Terminal) on(PIPE_BASE + this.terminalWord(object, T.Input) * I.WORDS + I.ReadWait)
    if (kind === FileKind.PipeRead) on(PIPE_BASE + object * I.WORDS + I.ReadWait)
    if (kind === FileKind.PipeWrite) this.watchRoom(object, on)
  }
  /**
   * Waits until a pipe has room for `bytes`. Linux and FreeBSD wake writers a page at a time, so that a reader of
   * single bytes does not wake a large writer for each. Their small writers wait longer than they must.
   */
  private waitForRoom(slot: number, row: number, bytes: number): number {
    this.needRoom(row, bytes)
    return this.waitOn(slot, row + I.WriteWait)
  }
  /** Calls `on` with the list of those who wait to write to a pipe, and sees to it that it is woken. */
  watchRoom(pipe: number, on: (list: number) => void): void {
    this.needRoom(PIPE_BASE + pipe * I.WORDS, PIPE_BUF)
    on(PIPE_BASE + pipe * I.WORDS + I.WriteWait)
  }
  private needRoom(row: number, bytes: number): void {
    const need = this.words[row + I.Need]!
    if (need === 0 || bytes < need) this.set(row + I.Need, bytes)
  }

  // Terminals

  /** A terminal between two pipes. `slot` keeps the other ends. */
  createTerminal(input: number, output: number, rows: number, columns: number): number {
    return this.change(this, this.createTerminalLocked, input, output, rows, columns)
  }
  private createTerminalLocked(input: number, output: number, rows: number, columns: number): number {
    const { words } = this
    for (let terminal = 0; terminal < MAX_TERMINALS; terminal++) {
      const row = TERMINAL_BASE + terminal * T.WORDS
      if (words[row + T.State]) continue
      words.fill(0, row + 1, row + T.WORDS)
      words[row + T.Input] = input
      words[row + T.Output] = output
      words[row + T.Rows] = rows
      words[row + T.Columns] = columns
      this.set(row + T.State, 1)
      return terminal
    }
    return -Errno.MFILE
  }
  freeTerminal(terminal: number): void {
    this.change(this, this.freeTerminalLocked, terminal)
  }
  private freeTerminalLocked(terminal: number): void {
    this.set(TERMINAL_BASE + terminal * T.WORDS + T.State, 0)
  }
  terminalWord(terminal: number, field: T): number {
    return Atomics.load(this.words, TERMINAL_BASE + terminal * T.WORDS + field)
  }
  setTerminalWord(terminal: number, field: T, value: number): void {
    this.change(this, this.setTerminalLocked, TERMINAL_BASE + terminal * T.WORDS + field, value)
  }
  private setTerminalLocked(at: number, value: number): void {
    this.set(at, value)
  }
  /** A copy of the words of `struct termios`. */
  termios(terminal: number): Int32Array {
    return this.change(this, this.termiosLocked, terminal)
  }
  private termiosLocked(terminal: number): Int32Array {
    const at = TERMINAL_BASE + terminal * T.WORDS + T.Termios
    return this.words.slice(at, at + TERMIOS_WORDS)
  }
  setTermios(terminal: number, next: Int32Array): void {
    this.change(this, this.setTermiosLocked, terminal, next)
  }
  private setTermiosLocked(terminal: number, next: Int32Array): void {
    const at = TERMINAL_BASE + terminal * T.WORDS + T.Termios
    for (let word = 0; word < TERMIOS_WORDS; word++) this.set(at + word, next[word]!)
  }
  openTerminal(slot: number, terminal: number, fdFlags: number, flags: number): number {
    return this.change(this, this.openTerminalLocked, slot, terminal, fdFlags, flags)
  }
  private openTerminalLocked(slot: number, terminal: number, fdFlags: number, flags: number): number {
    const file = this.newFile(FileKind.Terminal, terminal, flags, slot)
    if (file === NONE) return -Errno.NFILE
    const fd = this.bind(slot, 0, file, fdFlags)
    if (fd < 0) this.undoAll()
    return fd
  }

  /** A reader asks how many bytes it can take now, under the lock. */
  readable(pipe: number): number {
    const row = PIPE_BASE + pipe * I.WORDS
    const bytes = this.held(pipe)
    if (!bytes && this.words[row + I.Writers] !== 0) this.askForInput(row)
    return bytes
  }
  /** A nonblocking read or poll can ask for input without joining a wait list. */
  private askForInput(row: number): void {
    const source = this.words[row + I.Source]!
    if (!source) return
    this.set(row + I.Source, 0)
    this.wakes.push(rowOf(source - 1) + P.Wake)
  }

  /** Copies up to `length` bytes into `target`. Zero is end of file. */
  readPipe(slot: number, pipe: number, nonblocking: boolean, target: Uint8Array): number {
    return this.change(this, this.readPipeLocked, slot, pipe, nonblocking, target)
  }
  private readPipeLocked(slot: number, pipe: number, nonblocking: boolean, target: Uint8Array): number {
    return this.fromPipe(slot, pipe, nonblocking, target)
  }
  /** The same as part of an update. */
  fromPipe(slot: number, pipe: number, nonblocking: boolean, target: Uint8Array): number {
    const { words, bytes } = this
    const { length } = target
    const row = PIPE_BASE + pipe * I.WORDS
    const size = words[row + I.Bytes]!
    const tail = words[row + I.Tail]!
    const held = (words[row + I.Head]! - tail) | 0
    if (held === 0) {
      if (words[row + I.Writers] === 0) return 0
      this.askForInput(row)
      return nonblocking ? -Errno.AGAIN : this.waitOn(slot, row + I.ReadWait)
    }
    const count = Math.min(held, length)
    const base = this.ringOf(pipe)
    const from = tail & (size - 1)
    const first = Math.min(count, size - from)
    target.set(bytes.subarray(base + from, base + from + first))
    if (first < count) target.set(bytes.subarray(base, base + count - first), first)
    this.set(row + I.Tail, (tail + count) | 0)
    const need = words[row + I.Need]!
    // Only when it was too little before. Whoever watches for changes hears of each one once.
    if (need !== 0 && size - held < need && size - held + count >= need) {
      this.set(row + I.Need, 0)
      this.wakeWaiters(row + I.WriteWait)
    }
    return count
  }

  /** Writes what fits. A write of up to PIPE_BUF bytes goes in whole or not at all. */
  writePipe(slot: number, pipe: number, nonblocking: boolean, source: Uint8Array): number {
    return this.change(this, this.writePipeLocked, slot, pipe, nonblocking, source)
  }
  private writePipeLocked(slot: number, pipe: number, nonblocking: boolean, source: Uint8Array): number {
    return this.intoPipe(slot, pipe, nonblocking, source)
  }
  /** The same as part of an update. */
  intoPipe(slot: number, pipe: number, nonblocking: boolean, source: Uint8Array): number {
    const { words, bytes } = this
    const { length } = source
    const row = PIPE_BASE + pipe * I.WORDS
    if (length === 0) return 0
    if (words[row + I.Readers] === 0) return -Errno.PIPE
    const head = words[row + I.Head]!
    const held = (head - words[row + I.Tail]!) | 0
    if (length > words[row + I.Bytes]! - held) this.grow(pipe)
    const size = words[row + I.Bytes]!
    const room = size - held
    if (room === 0 || (length <= PIPE_BUF && room < length))
      return nonblocking ? -Errno.AGAIN : this.waitForRoom(slot, row, Math.min(length, PIPE_BUF))
    const count = Math.min(room, length)
    const base = this.ringOf(pipe)
    const to = head & (size - 1)
    const first = Math.min(count, size - to)
    bytes.set(first < length ? source.subarray(0, first) : source, base + to)
    if (first < count) bytes.set(source.subarray(first, count), base)
    this.set(row + I.Head, (head + count) | 0)
    this.wakeWaiters(row + I.ReadWait)
    return count
  }

  // Checks for the tests

  /** Checks the tables while others keep working: under the lock no update is half done. */
  auditLive(): Promise<string[]> {
    return this.whenTaken(() => this.audit(true))
  }

  /** The same for an agent that may sleep. */
  auditNow(): string[] {
    this.take()
    const wrong = this.audit(true)
    this.mutex.drop()
    return wrong
  }

  /** Makes a dead Worker's number usable again. */
  async revive(worker: number, isPointless?: () => boolean): Promise<void> {
    // With the lock free it is all done when this returns, whichever core does it.
    if (this.core && (await this.whenFree(() => this.core?.revive(worker), Infinity, isPointless))) return
    await this.whenTaken(() => {
      const row = WORKER_BASE + worker * W.WORDS
      this.set(row + W.State, WorkerState.Off)
      for (let at = KNOWN_BASE + worker * KNOWN_WORDS, end = at + KNOWN_WORDS; at < end; at++) if (this.words[at] !== 0) this.set(at, 0)
      this.mutex.admit(worker + 1)
    }, Infinity, isPointless)
  }

  /** Every count recomputed from what refers to it. Unlocked, call it only on a quiet kernel. */
  audit(locked = false): string[] {
    const { words } = this
    const wrong: string[] = []
    const refs = new Int32Array(MAX_FILES)
    const live = (slot: number) => words[PROC_BASE + slot * P.WORDS + P.State] !== ProcState.Free
    for (let slot = 0; slot < this.at.processes; slot++) {
      const holder = words[rowOf(slot) + P.HeldBy]! - 1
      if (holder !== NONE && words[WORKER_BASE + holder * W.WORDS + W.State] !== WorkerState.Dead) wrong.push(`process ${slot} kept for a live Worker`)
      if (!live(slot) && holder === NONE) continue
      if (live(slot) && slot >= this.procHigh) wrong.push(`process ${slot} is above all`)
      for (let fd = 0; fd < MAX_FDS; fd++) {
        if (this.file(slot, fd) >= 0) refs[this.file(slot, fd)]!++
        if (fd >= words[PROC_BASE + slot * P.WORDS + P.FdHigh]! && this.fdWord(slot, fd) !== 0) wrong.push(`process ${slot} has descriptor ${fd} above all`)
      }
      if (words[PROC_BASE + slot * P.WORDS + P.Cwd]) refs[words[PROC_BASE + slot * P.WORDS + P.Cwd]! - 1]!++
      for (const use of [P.Uses, P.UsesToo, P.Program, P.Closing]) if (words[rowOf(slot) + use]) refs[words[rowOf(slot) + use]! - 1]!++
    }
    this.auditThreads(wrong)
    auditApps(this, wrong)
    const readers = new Int32Array(this.at.pipes)
    const writers = new Int32Array(this.at.pipes)
    for (let file = 0; file < MAX_FILES; file++) {
      const kind: FileKind = this.fileWord(file, F.Kind)
      const expected = kind === FileKind.Free ? 0 : this.fileWord(file, F.Refs)
      if (this.isUntold(file, kind)) this.auditUntold(file, wrong)
      else if (kind !== FileKind.Free && expected === 0) wrong.push(`file ${file}: open, and nobody has it`)
      if (refs[file] !== expected) wrong.push(`file ${file}: ${expected} refs noted, ${refs[file]} held`)
      if (kind === FileKind.PipeRead) readers[this.fileWord(file, F.Target)]!++
      if (kind === FileKind.PipeWrite) writers[this.fileWord(file, F.Target)]!++
    }
    this.onAudit?.(readers, writers)
    const owned = new Int32Array(this.at.blocks)
    for (let pipe = 0; pipe < this.at.pipes; pipe++) {
      const row = PIPE_BASE + pipe * I.WORDS
      if (!words[row + I.State]) {
        if (readers[pipe]! + writers[pipe]! > 0) wrong.push(`pipe ${pipe} is free but has open ends`)
        continue
      }
      const block = words[row + I.Block]!
      if (block !== NONE) owned[block] = PIPE_TAG + pipe
      if (words[row + I.Bytes] !== (block === NONE ? SMALL_PIPE_BYTES : BLOCK_BYTES)) wrong.push(`pipe ${pipe} has ${words[row + I.Bytes]} bytes`)
      if (words[row + I.Readers] !== readers[pipe] || words[row + I.Writers] !== writers[pipe])
        wrong.push(`pipe ${pipe}: ${words[row + I.Readers]}/${words[row + I.Writers]} noted, ${readers[pipe]}/${writers[pipe]} held`)
    }
    if (this.counts().blocks !== words[G.Blocks]) wrong.push(`${words[G.Blocks]} blocks noted, ${this.counts().blocks} taken`)
    for (let block = 0; block < this.at.blocks; block++) {
      const tag = words[BLOCK_BASE + block]!
      if (tag >= TEXT_TAG) {
        const row = FILE_BASE + (tag - TEXT_TAG) * F.WORDS
        if (words[row + F.Kind] !== FileKind.Computed || words[row + F.Aux] !== block + 1) wrong.push(`block ${block} has the text of a file that is closed`)
        continue
      }
      // Those of Workers have a look of their own, see `auditLent`, and those of modules one in their module.
      if (tag >= QUARANTINE_TAG) continue
      if (tag > 0 && tag <= MOST_PROCS) {
        if (!live(tag - 1)) wrong.push(`block ${block} belongs to a process that is gone`)
        continue
      }
      if (tag !== owned[block]) wrong.push(`block ${block}: tag ${tag}, expected ${owned[block]}`)
    }
    this.auditLent(locked, wrong)
    let queued = 0
    for (let slot = 0; slot < this.at.processes; slot++) if (this.proc(slot, P.State) === ProcState.Ready) queued++
    if (queued !== words[G.Queued]) wrong.push(`${words[G.Queued]} processes in the queue noted, ${queued} there`)
    if (words[this.count]) wrong.push(`${words[this.count]} words left in the undo log`)
    if (this.mutex.holder && !locked) wrong.push(`lock held: ${this.mutex.holder}`)
    return wrong
  }

  /**
   * The blocks that Workers have. One that was told to stop keeps all that it may still write into, until `recover`. One that
   * lives gets a block for a step of a long write and copies the bytes into it without the lock, see `lent.rs`. So a look while
   * others keep working may find one there, and a quiet kernel has none.
   */
  private auditLent(locked: boolean, wrong: string[]): void {
    const borrowers = new Set<number>()
    for (let block = 0; block < this.at.blocks; block++) {
      const tag = this.words[BLOCK_BASE + block]!
      if (tag < QUARANTINE_TAG || tag >= MODULE_TAG) continue
      const worker = tag - QUARANTINE_TAG
      if (this.words[WORKER_BASE + worker * W.WORDS + W.State] === WorkerState.Dead) continue
      if (!locked || !this.mayBorrow(worker)) wrong.push(`block ${block} kept for a live Worker`)
      else if (borrowers.has(worker)) wrong.push(`block ${block} is one more lent to Worker ${worker}`)
      borrowers.add(worker)
    }
  }
  /** Whether a program may run in this Worker now. None does before it has begun, nor while it rests. */
  private mayBorrow(worker: number): boolean {
    return this.words[WORKER_BASE + worker * W.WORDS + W.State] !== WorkerState.Off && this.restingSince(worker) === NONE
  }

  private auditThreads(wrong: string[]): void {
    const { words } = this
    const threads = new Int32Array(this.at.processes)
    const waiters = new Int32Array(this.at.processes)
    const users = new Int32Array(MAX_MEMORIES)
    for (let slot = 0; slot < this.at.processes; slot++) {
      const row = rowOf(slot)
      if (words[row + P.State] === ProcState.Free) continue
      const home = words[row + P.Home]!
      if (home !== slot) threads[home]!++
      if (words[row + P.Futex] === Futex.Waiting) waiters[home]!++
      if (words[row + P.Memory]) users[words[row + P.Memory]! - 1]!++
      if (words[row + P.KeptMemory]) users[words[row + P.KeptMemory]! - 1]!++
    }
    for (let slot = 0; slot < this.at.processes; slot++) {
      const row = rowOf(slot)
      if (words[row + P.State] === ProcState.Free) {
        if (threads[slot]) wrong.push(`process ${slot} is gone and has ${threads[slot]} threads`)
        continue
      }
      if (words[row + P.Home] !== slot) continue
      let listed = 0
      for (let thread = this.nextThread(slot); thread !== NONE && listed <= MAX_THREADS; thread = this.nextThread(thread)) listed++
      if (words[row + P.Threads] !== threads[slot] || listed !== threads[slot]) wrong.push(`process ${slot}: ${words[row + P.Threads]} threads noted, ${listed} listed, ${threads[slot]} there`)
      if (words[row + P.Waiters] !== waiters[slot]) wrong.push(`process ${slot}: ${words[row + P.Waiters]} waiters noted, ${waiters[slot]} there`)
    }
    for (let memory = 0; memory < MAX_MEMORIES; memory++) {
      const { state, size, counts } = this.memoryAt(memory)
      const used = state === MemoryState.Used || state === MemoryState.Kept ? 1 : 0
      if (used !== users[memory]) wrong.push(`memory ${memory}: used ${used}, ${users[memory]} processes have it`)
      if (counts < size || (counts > size && state !== MemoryState.Kept)) wrong.push(`memory ${memory}: ${counts} pages count, and it has ${size}`)
      if (size !== 0 && state === MemoryState.None) wrong.push(`memory ${memory}: ${size} pages, and nobody has made it`)
    }
  }

  /** `kind` is what the row said. Its Worker may make it free at any time, without the lock, so nobody looks for that twice. */
  private isUntold(file: number, kind: FileKind): boolean {
    return this.types[kind]?.isUntold?.(file) ?? false
  }
  /** Somebody is to tell the host, or whoever buries that Worker. One that is told to stop is dead here long before it is buried. */
  private auditUntold(file: number, wrong: string[]): void {
    if (~this.fileWord(file, F.Own) > PAGE_OWNER) wrong.push(`file ${file}: closed, and nobody tells the host`)
  }
  /** What is in use. An open file that nobody has any more is not, also when its row isn't free yet. */
  counts(): { processes: number; files: number; pipes: number; blocks: number } {
    const { words } = this
    let files = 0
    for (let file = 0; file < MAX_FILES; file++) {
      const kind: FileKind = this.fileWord(file, F.Kind)
      if (kind !== FileKind.Free && !this.isUntold(file, kind)) files++
    }
    const count = (base: number, stride: number, total: number) => {
      let used = 0
      for (let i = 0; i < total; i++) if (words[base + i * stride]) used++
      return used
    }
    return {
      processes: count(PROC_BASE + P.State, P.WORDS, this.at.processes),
      files,
      pipes: count(PIPE_BASE + I.State, I.WORDS, this.at.pipes),
      blocks: count(BLOCK_BASE, 1, this.at.blocks),
    }
  }
}

export { exited }
