/** What a case is, and the calls that many of them make. */
import {
  FdFlag,
  Open,
  type SignalMode,
  WaitId,
  WaitOption,
  Whence,
} from "../../../kernel/abi/wire.ts"
import { DupFlag, FOLLOW, STAT_BYTES } from "../../../kernel/abi/file-calls.ts"
import {
  END,
  Head,
  InodeField,
  PAGE,
  PAGE_WORDS,
  PageField,
  PageState,
  STEP_LOOKS,
} from "../../../kernel/tables/store.ts"
import type { HostCalls } from "../../../kernel/core/host-calls.ts"
import type { Scheduler } from "../../../kernel/core/host/scheduler.ts"
import type { Kernel } from "../core.ts"
import { comparisonKernel, completed } from "../host-reply.ts"
import { Job, Kept, NONE, P, PROC_BASE, ProcState } from "../../../kernel/tables/layout.ts"
import { LIBC_CANCEL } from "../../../kernel/abi/process.ts"
import type { MaskChange } from "../../../kernel/tables/process.ts"
import type { Task } from "../../../kernel/worker/task/task.ts"
import { LockKind } from "../../../kernel/tables/file-locks.ts"
import { observe as observeFor } from "../core/eventful.ts"
import { lockAll as lockFor } from "../core/programs.ts"
import { allWritten, AT_CWD, type World } from "../world.ts"
import { EAGAIN, ENOSPC } from "../../../core/control/errno.ts"
import type { Listed } from "./look/entries.ts"
import { errnoName, mistakeOf } from "./look/results.ts"
import type { Answer, Program } from "./program.ts"

/** The signal that ends a thread, as a program knows it. In the tables it is `Signal.CANCEL`. */
export const CANCEL = LIBC_CANCEL

export interface Case {
  /** What was there before the call. */
  readonly prepare?: (p: Program) => unknown
  /** What it answers is compared too, also when that takes a while. */
  readonly call: (p: Program) => unknown
  /**
   * The Worker of the caller ends for good, with all its programs, and another one clears up. For the end of a process, which
   * is not one change. The caller is then a child of the first process, and everybody else lives in another Worker.
   */
  readonly isLost?: boolean
  /** After a stop, whoever clears up buries this Worker too. For what the page does with a Worker, which it does again then. */
  readonly buries?: number
  /**
   * Rust leaves this call to TypeScript, so the case only shows that nothing is left behind by that. Whoever ports the call
   * takes this away. The comparison fails when it is missing, and when it is no longer true.
   */
  readonly notInRust?: true
  /**
   * Rust makes several changes where TypeScript makes one, so a stop between them leaves what TypeScript never does. Then only
   * the rules of the tables hold after a stop. Say why nobody minds. Of a descriptor that closes, the row of the process says
   * what is still to be done, and `ends` in `core/stopped.ts` shows that somebody does it.
   */
  readonly isInPieces?: true
  /**
   * The status with which the program ends in this call, for a case that is several changes. When its Worker is lost between them,
   * everybody hears this in Rust, and in TypeScript that it was killed.
   */
  readonly ends?: number
  /** Why real Linux answers something else, see `suites/on-linux.ts`. It has to be true, and to be needed. The written answer says it too. */
  readonly unlikeLinux?: string
  /**
   * Linux doesn't do the same each time here, so only the reason is written, and not what it does. Nothing else may differ than this:
   * `takesOf`: a terminal takes some of so many bytes, or none. `entries`: a list goes on from a place or has no room for all, and which
   * of these entries it has is up to the file system.
   */
  readonly linuxVaries?: { readonly takesOf: number } | { readonly entries: readonly Listed[] }
  /**
   * Why the TypeScript core does something else, which keeps its faults until it goes. The comparison then wants a difference, and
   * the written answer has what Rust does. For several calls in a row see `core/repaired.ts`.
   */
  readonly unlikeTypeScript?: string
  /**
   * What has changed may have made room, so the call waits. Rust asks the disk Worker for a save. TypeScript asks it for room, which on
   * a page without storage never ends the save that is under way, so the call asks until it gives up. Only the questions differ.
   */
  readonly waitsForSave?: true
  /**
   * The disk Worker sleeps. Whoever takes the lock over in Rust wakes it, and in TypeScript only when something is saved at all. One
   * wake too many harms nobody, so after a stop the comparison leaves out whether it sleeps. The written answer has what Rust does.
   */
  readonly isDiskWokenByRust?: true
  /** Only a program whose threads share its memory makes this call. */
  readonly needsThreads?: true
}
export type Cases = Readonly<Record<string, Case>>
/** All of these cases. Of two with one name only the last would run. */
export function joined(...groups: readonly Cases[]): Cases {
  const names = groups.flatMap((group) => Object.keys(group))
  const twice = names.filter((name, i) => names.indexOf(name) !== i)
  if (twice.length > 0) throw new Error(`two cases have the name "${twice.join('" and "')}"`)
  return Object.assign({}, ...groups) as Cases
}

/** A preparation can go on until there is no more room, which is no mistake. */
const FULL: readonly number[] = [ENOSPC, EAGAIN]
/** Does what was there before the call. A mistake in it ends the case, which would show something else than its name says. */
export function prepareWith(p: Program, { prepare }: Pick<Case, "prepare">): void {
  const { around } = p
  p.around = (name, make) => {
    const answer = make()
    const mistake = mistakeOf(name, answer)
    if (mistake !== 0 && !FULL.includes(mistake))
      throw new Error(`the preparation fails: ${name} answers ${errnoName(mistake)}`)
    return answer
  }
  prepare?.(p)
  p.around = around
  p.goOn()
}

/** Places in `USERS`. The first one is root. */
export const [ROOT, OWNER, GROUP, STRANGER] = [0, 1, 2, 3] as const
export const CWD = AT_CWD
export const READ = 0x2
export const READ_WRITE = 0x42
interface How {
  readonly flags?: number
  readonly rights?: number
  readonly fdflags?: number
  readonly mode?: number
  readonly dir?: number
  readonly follow?: number
}
/** `p.word()` has the descriptor then. Descriptors are given from 0 on. */
export function open(p: Program, path: string, how: How = {}): Answer {
  const { flags = 0, rights = READ, fdflags = 0, mode = 0o666, dir = CWD, follow = FOLLOW } = how
  return p.call("path_open_mode", dir, follow, path, flags, rights, 0, fdflags, mode)
}
export const CREATE = { flags: Open.CREAT, rights: READ_WRITE } as const
/** A new file with a few bytes in many places. One step of a cut looks at fewer places than there are, also when one page stays. */
export function fillFarApart(p: Program, path: string): void {
  open(p, path, CREATE)
  for (let i = 0; i <= STEP_LOOKS / PAGE_WORDS + 1; i++) p.writeAt(0, i * PAGE_WORDS * PAGE, 1)
  close(p, 0)
}
export const stat = (p: Program, path: string, follow: number = FOLLOW): Answer =>
  p.call("path_filestat_ext", CWD, follow, path, STAT_BYTES)
export const unlink = (p: Program, path: string): Answer => p.call("path_unlink_file", CWD, path)
export const close = (p: Program, fd: number): Answer => p.call("fd_close", fd)
export const dup2 = (p: Program, fd: number, target: number): Answer =>
  p.call("fd_dup", fd, target, DupFlag.EXACT)
export function fifo(p: Program): void {
  p.call("path_mkfifo", CWD, "/open/fifo", 0o666)
  open(p, "/open/fifo", { rights: READ_WRITE })
}
export const pipe = (p: Program, flags = 0): Answer => p.call("pipe2", undefined, flags)
export const neverWaits = (p: Program, fd: number): Answer =>
  p.call("fd_fdstat_set_flags", fd, FdFlag.NONBLOCK)
export const wait = (p: Program, options: number = WaitOption.EXITED, id = 0): Answer =>
  p.call("waitid", id === 0 ? WaitId.ALL : WaitId.PID, id, options)
/** What `sigprocmask` gets: the signals 1 to 64, a bit each. */
export const signals = (...some: readonly number[]): Uint8Array =>
  new Uint8Array(
    BigUint64Array.of(some.reduce((all, signal) => all | (1n << BigInt(signal - 1)), 0n)).buffer,
  )
export const mask = (p: Program, how: MaskChange, ...some: readonly number[]): unknown =>
  p.call("signal_mask", how, signals(...some))
export const isOwn = (p: Program, signal: number, mode: SignalMode): unknown =>
  p.call("signal", signal, mode)
export function childOf(p: Program): Task {
  const child = p.fork()
  if (typeof child === "number") throw new Error(`no child: ${child}`)
  return child
}
/** Keep the Linux comparison until its sandbox says that it has no more processes. */
export function fillProcessRows(p: Program): void {
  const children = new Set<number>()
  for (;;) {
    const child = p.fork()
    if (typeof child === "number") {
      if (child !== -EAGAIN) throw new Error(`unexpected fork refusal: ${child}`)
      break
    }
    if (children.has(child.slot)) throw new Error(`repeated child slot ${child.slot}`)
    children.add(child.slot)
  }
  // A fork by a program leaves the last rows available to the page.
  const { kernel } = p
  for (let slot = 0; slot < kernel.at.processes - Kept.Procs; slot++)
    if (kernel.proc(slot, P.State) === ProcState.Free)
      throw new Error(`fork stopped with an unused process slot: ${slot}`)
}
/** What `call` does as somebody else. */
export function as(p: Program, caller: Parameters<Program["as"]>[0], call: () => unknown): void {
  const { task } = p
  p.as(caller)
  call()
  p.as(task)
}
/** The core that makes the changes of this Worker. */
export const coreOf = (kernel: Scheduler): HostCalls | Kernel =>
  kernel.core ?? comparisonKernel(kernel)
/** Makes a change that answers nothing. Rust says when it is done, and TypeScript doesn't. */
export function change(
  kernel: Scheduler,
  what: string,
  act: (core: HostCalls | Kernel) => true | void,
): void {
  const { core } = kernel
  if (core) completed(act(core), what)
  else act(comparisonKernel(kernel))
}
/** Where the words of the row of a file begin in the store. */
export const fileRow = ({ world }: Program, path: string): number =>
  world.at.inode + world.rowOf(path) * InodeField.WORDS
/** The next byte that the caller reads or writes is at `place`. */
export function goTo(p: Program, fd: number, place: number): void {
  const now = p.world.by.seek(p.task, fd, place, Whence.SET)
  if (now !== place) throw new Error(`descriptor ${fd} is at ${now}, not at ${place}`)
}
/** The file of the caller has so many bytes from now on. */
export function cutTo(p: Program, fd: number, bytes: number): void {
  const answer = p.world.by.truncate(p.task, fd, bytes)
  if (answer !== 0) throw new Error(`descriptor ${fd} was not cut to ${bytes} bytes: ${answer}`)
}
/**
 * As in the middle of a call that uses both files, when somebody has closed their descriptors since. The process keeps each file, so
 * the files count as many uses as before.
 */
export function leaveToCall(
  { words, kernel }: World,
  slot: number,
  fds: readonly [number, number],
): void {
  const row = PROC_BASE + slot * P.WORDS
  for (const [i, use] of [P.Uses, P.UsesToo].entries()) {
    const file = kernel.file(slot, fds[i]!)
    if (file < 0 || words[row + use] !== 0) throw new Error(`no use for descriptor ${fds[i]}`)
    words[row + use] = file + 1
    words[row + P.Fds + fds[i]!] = 0
  }
}
/** Another thread of the caller. Answers its row, or `NONE` for one that no Worker has begun. */
export function thread({ world, task }: Pick<Program, "world" | "task">, isBegun = true): number {
  world.jobs.addModule(0, Job.Thread)
  world.jobs.begin()
  world.jobs.setIdle(false)
  const number = world.programs.spawnThread(task.slot, 0, 0)
  if (number < 0) throw new Error(`no thread: ${number}`)
  task.threaded = true
  if (!isBegun) return NONE
  const slot = world.jobs.nextJob()
  if (slot === NONE) throw new Error("nobody took the thread")
  world.jobs.finishJob(slot)
  return slot
}
/** Files in this directory are only in memory. */
export const MEMORY = "/open/d"
export const mountMemory = ({ world: { root } }: Program): void => root.mount(MEMORY)
/** Nobody needs what this page holds, so it is the first of those that are free. */
function givePageBack(w: Int32Array, row: number, page: number): void {
  w[row + PageField.STATE] = w[row + PageField.PLACE] = 0
  w[row + PageField.NEXT] = w[Head.PAGE_FREE]!
  w[Head.PAGE_FREE] = page
  w[Head.PAGES_LEFT]!++
}
/** The disk Worker copies all pages that have changed, so they are off the list and no write may touch them. */
export function freezePages({ world: { at, store: w } }: Pick<Program, "world">): void {
  for (let page = w[Head.DIRTY_PAGES]!; page !== END;) {
    const row = at.pageTable + page * PageField.WORDS
    const next = w[row + PageField.NEXT]!
    if ((w[row + PageField.STATE]! & PageState.DROPPED) !== 0) givePageBack(w, row, page)
    else w[row + PageField.STATE] = PageState.FROZEN
    page = next
  }
  w[Head.DIRTY_PAGES] = END
  w[Head.DIRTY_PAGE_COUNT] = 0
  w[Head.PAGE_AGAIN] = 0
}
/** As right after the disk Worker has saved everything. */
export function allSaved(p: Pick<Program, "world">): void {
  freezePages(p)
  allWritten(p.world)
  p.world.store[Head.MARKED] = 1
}
/** Locks all of an open file, for the process or for whoever has that file. */
export const lockAll = (p: Program, owner: Task, fd: number, kind: LockKind): void =>
  lockFor(p.world, owner, fd, kind)
/** The caller hears of all that happens to a file, or in a directory, with a new descriptor. */
export const observe = (p: Program, path: string): void => observeFor(p.world, p.task, path)
/** Another process has a lock on another file. Whoever lets go of a file has to ask whether it was locked. */
export function somebodyLocks(p: Program): void {
  const child = childOf(p)
  as(p, child, () => open(p, "/open/b"))
  lockAll(p, child, 0, LockKind.FLOCK)
}
