/**
 * The system call core. A kernel implements `Calls`, and `imports.ts` turns it into guest imports.
 *
 * Every call takes the calling process and plain values, and returns at once:
 * - a result of zero or more;
 * - a negative errno;
 * - `BLOCK`: it cannot finish now. The kernel has noted on `proc` what it waits for. The caller waits
 *   however its placement does, then makes the same call again with the same arguments;
 * - `GONE`: the calling program is over (it exited, was killed, or replaced itself). The import
 *   leaves the guest.
 */
import type { LentBytes, LentView } from "./guest.ts"

export const BLOCK = -0x10000
export const GONE = -0x10001
/** `AT_FDCWD` in Waffle's libc. */
export const AT_CWD = -2
/** `RLIM_INFINITY`. */
export const NO_LIMIT = 0xffffffffffffffffn

/** Filled in by `stat` and `fstat`. One record is reused for every call. */
export class Stat {
  dev = 0
  ino = 0
  type = 0
  fifo = false
  mode = 0
  nlink = 0
  uid = 0
  gid = 0
  size = 0
  blocks = 0
  rdev = 0
  /** Read, contents changed, status changed: nanoseconds since 1970, two words each, the low half first. */
  readonly times = new Int32Array(6)
}
/** Filled in by `readdir`. */
export class DirEntry {
  name = ""
  ino = 0
  type = 0
  /** The cookie that continues after this entry. */
  next = 0
}
/** Filled in by `waitid`. `pid` is 0 when WNOHANG found nothing. */
export class ChildEvent {
  pid = 0
  code = 0
  status = 0
}
/** Filled in by `fdstat`. */
export class FdStat {
  type = 0
  flags = 0
  access = 0
  /** A pipe, a socket or a terminal has no position. `isatty` looks for that. */
  hasPosition = true
}
/** Filled in by `claim`. */
export class SignalInfo {
  code = 0
  pid = 0
  status = 0
}
export interface PollEntry {
  readonly fd: number
  /** `Access.READ`, `Access.WRITE`, `WANT_END`, or 0 to watch for errors only. */
  readonly want: number
  /** Linux `poll` bits, set by the call. Zero means not ready. */
  revents: number
  bytes: number
  errno: number
}
/** Argument or environment strings: each one NUL-terminated, back to back. */
export interface StringBlock {
  readonly bytes: Uint8Array
  readonly count: number
}
export interface ExecRequest {
  readonly executable: string
  readonly argv: StringBlock
  readonly environ: StringBlock
}
/** libc's numbers, `FDOP_*`. */
export enum FileActionKind {
  CLOSE = 1,
  DUP2 = 2,
  OPEN = 3,
  CHDIR = 4,
  FCHDIR = 5,
  CLOSEFROM = 6,
}
/** One `posix_spawn` file action. `oflags` are libc's. */
export type FileAction =
  | {
      readonly kind: FileActionKind.OPEN
      readonly fd: number
      readonly path: string
      readonly oflags: number
      readonly mode: number
    }
  | {
      readonly kind: FileActionKind.CLOSE | FileActionKind.CLOSEFROM | FileActionKind.FCHDIR
      readonly fd: number
    }
  | { readonly kind: FileActionKind.DUP2; readonly source: number; readonly fd: number }
  | { readonly kind: FileActionKind.CHDIR; readonly path: string }
/** What the child does before its program starts: the signals, its session, its group, the file actions, then the search. */
export interface SpawnRequest extends ExecRequest {
  /** Directories to look in, separated by colons, when `executable` is a bare name. */
  readonly search: string | undefined
  readonly fileActions: readonly FileAction[]
  /** Undefined leaves the mask alone. */
  readonly signalMask: bigint | undefined
  /** The signals to stop ignoring. */
  readonly signalDefault: bigint
  /** The child begins a session, and with it a group. */
  readonly beginsSession: boolean
  /** The group it goes to, or 0 for one of its own. Undefined leaves it in that of its parent. */
  readonly group: number | undefined
}

export interface Calls<P> {
  /** The process is over. Its program must not run another instruction. */
  gone(p: P): boolean
  /** A handled signal can be delivered now. */
  deliverable(p: P): boolean
  /** It is stopped, and goes on when it is told to. */
  isStopped?(p: P): boolean
  /** How often it was stopped. */
  stops?(p: P): number
  /** The loop checkpoint. `BLOCK` asks the program to give way. */
  tick(p: P): number
  /** The calls it made have used up its turn, and it gives way after this one. */
  spent(p: P): boolean
  /** The C library puts signals off for now, and one has come. A call that would wait ends for it. `restarts`: the library may make that call again. */
  cutShort?(p: P, restarts: boolean): boolean
  /** A handler is about to run. What this answers is called when it is over, and says whether its signal asked the program to end. */
  handling?(p: P): () => boolean
  /** Whether the call that has just answered `BLOCK` waits for a file or a name from the page. Asked once after each such answer. */
  takeAskedPage?(p: P): boolean
  /** A signal has ended a `spawn` that waited. What was prepared for its child goes. */
  leaveSpawn?(p: P): void
  /** A signal waits that asks the program to end, and the program would run a handler for it. */
  isAskedToEnd?(p: P): boolean

  argv(p: P): StringBlock
  environ(p: P): StringBlock
  exit(p: P, code: number): number

  read(p: P, fd: number, into: LentBytes): number
  /** May write a part. A caller that must write everything calls again with the rest. With `goesOn` more comes right after it. */
  write(p: P, fd: number, from: LentBytes, goesOn?: boolean): number
  close(p: P, fd: number): number
  seek(p: P, fd: number, offset: number, whence: number): number
  fstat(p: P, fd: number, out: Stat): number
  fdstat(p: P, fd: number, out: FdStat): number
  setFlags(p: P, fd: number, flags: number): number
  truncate(p: P, fd: number, size: number): number
  /** Nanoseconds since 1970, or `TIME_NOW`. `undefined` leaves a time alone. */
  setTimes(p: P, fd: number, atime: bigint | undefined, mtime: bigint | undefined): number
  /** 1 when `out` holds an entry, 0 at the end. */
  readdir(p: P, fd: number, cookie: number, out: DirEntry): number
  /** The name of a preopened directory, or undefined. */
  preopen(p: P, fd: number): string | undefined
  /** The descriptors its program started with, without preopened directories. Only released programs ask. */
  inherited?(p: P): readonly number[]
  dup(p: P, fd: number, target: number, exact: boolean, cloexec: boolean): number
  cloexec(p: P, fd: number, mode: number): number
  /** The reading end in the low 16 bits, the writing end above. */
  pipe(p: P, flags: number): number
  ioctl(p: P, fd: number, request: number, arg: number, view: LentView): number
  /** With `isMasked` a signal that is due goes before the clock. */
  poll(p: P, entries: readonly PollEntry[], deadlineMs: number, isMasked: boolean): number

  open(
    p: P,
    dirfd: number,
    path: string,
    follow: boolean,
    oflags: number,
    access: number,
    fdflags: number,
    mode: number,
  ): number
  stat(p: P, dirfd: number, path: string, follow: boolean, out: Stat): number
  access(p: P, dirfd: number, path: string, mode: number, follow: boolean): number
  mkdir(p: P, dirfd: number, path: string, mode: number): number
  rmdir(p: P, dirfd: number, path: string): number
  unlink(p: P, dirfd: number, path: string): number
  rename(p: P, fromFd: number, from: string, toFd: number, to: string): number
  link(p: P, fromFd: number, from: string, follow: boolean, toFd: number, to: string): number
  symlink(p: P, target: string, dirfd: number, path: string): number
  readlink(p: P, dirfd: number, path: string): string | number
  chmod(p: P, dirfd: number, path: string, follow: boolean, mode: number): number
  chdir(p: P, path: string): number
  getcwd(p: P): string | number
  umask(p: P, mask: number): number

  pid(p: P): number
  ppid(p: P): number
  getpgid(p: P, pid: number): number
  setpgid(p: P, pid: number, pgid: number): number
  setsid?(p: P): number
  /**
   * Something comes before a call with this mask, or with one of all signals. Handlers are due, and it would hold all of
   * them back. When it lets one through, that one ends the wait. Or the program is stopped, and runs its handlers when it goes on.
   */
  wouldHoldBack?(p: P, mask?: bigint): boolean
  /** Another signal mask for as long as a call waits. `endSuspend` puts the old one back. */
  maskDuring?(p: P, set: bigint): void
  /** Before a handler runs, which may wait with a mask of its own. Call the answer after it. */
  putMaskAside?(p: P): (() => void) | undefined
  getsid?(p: P, pid: number): number
  kill(p: P, pid: number, signal: number): number
  killGroup(p: P, pgid: number, signal: number): number
  /** Ends the whole system, if it has a process number 1. */
  reboot?(p: P, command: number): number
  waitid(p: P, idtype: number, id: number, options: number, out: ChildEvent): number
  /** Absolute time on the `performance.now()` clock. */
  sleep(p: P, deadlineMs: number): number
  exec(p: P, request: ExecRequest): number
  /** Start a program as a child without a fork. Returns its pid. */
  spawn(p: P, request: SpawnRequest): number
  /** 0 when the program may unwind for `fork`, which the kernel then finds as it returns. */
  forkReserve(p: P): number
  forkResume(p: P): number
  /** `which` is a Linux resource. Answers its soft and its hard limit, each with all of its 64 bits. See `NO_LIMIT`. */
  getLimit(p: P, which: number): readonly [bigint, bigint]
  setLimit(p: P, which: number, soft: bigint, hard: bigint): number

  signal(p: P, signal: number, mode: number): number
  signalMask(p: P): bigint
  setSignalMask(p: P, how: number, set: bigint): number
  /** Replace the mask until a handler has run, and wait for one. */
  suspendSignals(p: P, set: bigint | undefined): number
  /** A handler has run: put the mask back. Returns -EINTR. */
  endSuspend(p: P): number
  claim(p: P, out: SignalInfo): number
}
