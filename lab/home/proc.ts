import type { StringBlock } from "../../packages/waffle/kernel/core-ts/abi/calls.ts"
import { Access, FdFlag, Signal } from "../../packages/waffle/kernel/core-ts/abi/wire.ts"
import type { Inode } from "./tree.ts"
import type { Image, Program } from "./program.ts"

export const PIPE_BYTES = 65536
export const PIPE_ATOMIC = 4096

/** Processes that wait for one thing. A process may be in several, and leaves all when woken. */
export class Queue {
  readonly waiting: Proc[] = []
  add(p: Proc): void {
    this.waiting.push(p)
    p.queues.push(this)
  }
  drop(p: Proc): void {
    const at = this.waiting.indexOf(p)
    if (at >= 0) this.waiting.splice(at, 1)
  }
}

const spareRings: Uint8Array[] = []

export class Pipe {
  private ring = spareRings.pop() ?? new Uint8Array(PIPE_BYTES)
  private head = 0
  length = 0
  readers = 0
  writers = 0
  readonly readable = new Queue()
  readonly writable = new Queue()

  get room(): number {
    return PIPE_BYTES - this.length
  }
  take(into: Uint8Array): number {
    const n = Math.min(into.length, this.length)
    const first = Math.min(n, PIPE_BYTES - this.head)
    into.set(this.ring.subarray(this.head, this.head + first))
    if (n > first) into.set(this.ring.subarray(0, n - first), first)
    this.length -= n
    this.head = this.length === 0 ? 0 : (this.head + n) % PIPE_BYTES
    return n
  }
  put(from: Uint8Array): number {
    const n = Math.min(from.length, this.room)
    const tail = (this.head + this.length) % PIPE_BYTES
    const first = Math.min(n, PIPE_BYTES - tail)
    this.ring.set(from.subarray(0, first), tail)
    if (n > first) this.ring.set(from.subarray(first, n), 0)
    this.length += n
    return n
  }
  release(): void {
    spareRings.push(this.ring)
    this.ring = new Uint8Array(0)
  }
}

/** Where a program's output leaves for the page. */
export type Sink = (bytes: Uint8Array) => void

export interface Listing {
  readonly names: string[]
  readonly nodes: Inode[]
}

/** An open file description. Descriptors that `dup` or `fork` made share it. */
export class OpenFile {
  refs = 0
  pos = 0
  node: Inode | undefined
  pipe: Pipe | undefined
  sink: Sink | undefined
  tty: Tty | undefined
  listing: Listing | undefined
  pathOnly = false
  preopen = false
  constructor(readonly access: number, public flags: number) {}

  get nonblocking(): boolean {
    return (this.flags & FdFlag.NONBLOCK) !== 0
  }
}

/** A terminal, as far as a shell and Ctrl-C need one. It has no line editing. */
export class Tty {
  readonly input: number[] = []
  readonly readable = new Queue()
  foreground = 0
  columns = 80
  rows = 24
  termios = new Uint8Array(60)
  constructor(readonly output: Sink) {}
}

export enum Life {
  RUNNING,
  ZOMBIE,
  REAPED,
}
export const SIGNAL_BIT: readonly bigint[] = Array.from({ length: Signal.MAX + 1 }, (_, n) => (n === 0 ? 0n : 1n << BigInt(n - 1)))
const NO_STRINGS: StringBlock = { bytes: new Uint8Array(0), count: 0 }

export interface ExitStatus {
  readonly code: number
  readonly signal: number
}

export class Proc {
  life = Life.RUNNING
  readonly children: Proc[] = []
  readonly files: (OpenFile | undefined)[] = []
  /** Close-on-exec, by descriptor. */
  readonly closing: boolean[] = []
  argv = NO_STRINGS
  environ = NO_STRINGS
  umask = 0o022
  exit: ExitStatus = { code: 0, signal: 0 }

  /** The image that runs this process, or would if it were not lent to a child. */
  image: Image | undefined
  /** Set by a successful `exec`, until the old image has left. */
  next: Program | undefined
  /** It has made no system call since its image was made. */
  fresh = false
  /** What `fork` returns in this process. */
  forkResult = 0

  /** The queues it is in, and how to resume it. */
  readonly queues: Queue[] = []
  resume: (() => void) | undefined
  timer: ReturnType<typeof setTimeout> | undefined
  /** It gave way at a loop check, and goes on after a turn of the event loop. */
  /** It waits only until the instance of a child that has ended is free, which takes no other program. */
  brief = false
  yielding = false
  /** Woken when a child ends. */
  readonly childEnded = new Queue()
  onExit: ((status: ExitStatus) => void) | undefined

  mask = 0n
  pending = 0n
  handled = 0n
  ignored = 0n
  noChildWait = false
  /** The mask to put back when `sigsuspend` returns. */
  suspended: bigint | undefined
  critical = 0
  /** A handled signal is pending and not blocked. Kept in step by the kernel. */
  due = false
  childInfo = { pid: 0, code: 0, status: 0 }
  readonly limits = new Map<number, readonly [number, number]>()

  constructor(readonly pid: number, public parent: Proc | undefined, public pgid: number, public cwd: Inode) {}

  freeFd(from = 0): number {
    let fd = from
    while (this.files[fd]) fd++
    return fd
  }
  install(fd: number, file: OpenFile, closing = false): number {
    file.refs++
    this.files[fd] = file
    this.closing[fd] = closing
    return fd
  }
}

export const canRead = (file: OpenFile): boolean => (file.access & Access.READ) !== 0
export const canWrite = (file: OpenFile): boolean => (file.access & Access.WRITE) !== 0
