/**
 * The calls of a program that the host answers around the core. A Worker implements `Calls`, `placement.ts` waits by it, and
 * `imports.ts` turns it into guest imports.
 *
 * Every call takes the calling process and plain values, and returns at once:
 * - a result of zero or more;
 * - a negative errno;
 * - `BLOCK`: it cannot finish now. It is noted on `proc` what it waits for. The caller waits
 *   however its placement does, then makes the same call again with the same arguments;
 * - `GONE`: the calling program is over (it exited, was killed, or replaced itself). The import
 *   leaves the guest.
 */
export const BLOCK = -0x10000
export const GONE = -0x10001
/** `AT_FDCWD` in Waffle's libc. */
export const AT_CWD = -2

/** What a call says of a file that isn't in the tables. One record is reused for every call. */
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
/** How a child has ended. `pid` is 0 when nothing was there yet. */
export class ChildEvent {
  pid = 0
  code = 0
  status = 0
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

  /** The name of a preopened directory, or undefined. */
  preopen(p: P, fd: number): string | undefined
  /**
   * Something comes before a call with this mask, or with one of all signals. Handlers are due, and it would hold all of
   * them back. When it lets one through, that one ends the wait. Or the program is stopped, and runs its handlers when it goes on.
   */
  wouldHoldBack?(p: P, mask?: bigint): boolean
  /** Before a handler runs, which may wait with a mask of its own. Call the answer after it. */
  putMaskAside?(p: P): (() => void) | undefined
  exec(p: P, request: ExecRequest): number
  /** Start a program as a child without a fork. Returns its pid. */
  spawn(p: P, request: SpawnRequest): number
  /** 0 when the program may unwind for `fork`, which the kernel then finds as it returns. */
  forkReserve(p: P): number
  forkResume(p: P): number
  /**
   * A child that begins as `wasi_thread_start(1, record)` in a copy of the memory. Its pid, a negative errno, or `GONE`. It is never
   * called on the program's own stack.
   */
  forkCall(p: P, record: number): Promise<number>
  signal(p: P, signal: number, mode: number): number
}
