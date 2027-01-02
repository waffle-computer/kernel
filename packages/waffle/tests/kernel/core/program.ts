/** A program without code: a test makes its calls and looks into its memory. */
import { wrapped } from "../../../kernel/abi/gate.ts"
import { causeOf, Jspi, jspiPlacement, parkPlacement } from "../../../kernel/abi/placement.ts"
import { type Clock, RIGHT_READ, TIMER_ABSTIME, Whence } from "../../../kernel/abi/wire.ts"
import { FOLLOW, STAT_BYTES } from "../../../kernel/abi/file-calls.ts"
import { Ioctl } from "../../../kernel/tables/termios.ts"
import { RustCore } from "../../../kernel/core/core.ts"
import { makePlace, type Place } from "../../../kernel/worker/program.ts"
import type { MappedPrograms } from "../../../kernel/shared-memory/entry/contract.ts"
import type { Hand } from "../../../../../lab/combined/core/cases.ts"
import type { Task } from "../../../kernel/worker/task/task.ts"
import { AT_CWD } from "../world.ts"
import { SOCKET_IMPORTS, type SocketName } from "./socket-steps.ts"
import { answersAt, type Asked, putQuestions } from "./polling.ts"
import { putText } from "./put-text.ts"

export const WASI = "wasi_snapshot_preview1"
export const PROC = "runtime_proc"
export const FS = "runtime_fs"
/** The calls of `eventful-program.ts` and `watching-program.ts`. A kernel without them answers `ENOSYS`. */
const EVENTFUL = [
  "eventfd",
  "timerfd_create",
  "timerfd_settime",
  "timerfd_gettime",
  "signalfd",
  "pidfd_open",
  "epoll_create1",
  "epoll_ctl",
  "epoll_pwait",
] as const
const WATCHING = ["inotify_init1", "inotify_add_watch", "inotify_rm_watch"] as const
const [WAIT32, WAIT64] = ["__waffle_wait32", "__waffle_wait64"] as const
/** What such a program imports. */
const WANTED: readonly (readonly [module: string, name: string])[] = [
  [WASI, "fd_read"],
  [WASI, "fd_write"],
  [WASI, "fd_seek"],
  [WASI, "fd_tell"],
  [WASI, "fd_fdstat_get"],
  [WASI, "fd_filestat_get"],
  [WASI, "path_filestat_get"],
  [WASI, "fd_filestat_set_size"],
  [WASI, "fd_allocate"],
  [WASI, "path_rename"],
  [WASI, "path_unlink_file"],
  [WASI, "path_create_directory"],
  [WASI, "path_readlink"],
  [FS, "path_truncate"],
  [FS, "umask"],
  [WASI, "fd_pread"],
  [WASI, "fd_pwrite"],
  [WASI, "fd_close"],
  [WASI, "fd_sync"],
  [WASI, "fd_datasync"],
  [FS, "sync"],
  [FS, "path_filestat_ext"],
  [FS, "path_statfs"],
  [FS, "fd_statfs"],
  [FS, "fd_filestat_ext"],
  [FS, "path_open_mode"],
  [FS, "path_access"],
  [FS, "path_filestat_set_mode"],
  [FS, "fd_filestat_set_mode"],
  [WASI, "path_link"],
  [FS, "fd_flock"],
  [FS, "fd_lock"],
  [PROC, "fd_dup"],
  [PROC, "signal_mask"],
  [PROC, "claim_signal"],
  [PROC, "sigsuspend"],
  [PROC, "signal_pending"],
  [PROC, "sigtimedwait"],
  [PROC, "pipe2"],
  [PROC, "waitid"],
  [PROC, "prlimit"],
  [PROC, "signal"],
  [PROC, "thread_id_of"],
  [PROC, "thread_kill"],
  [PROC, "thread_exit"],
  [WASI, "fd_readdir"],
  [PROC, "clock_nanosleep"],
  [PROC, "itimer_set"],
  [WASI, "clock_time_get"],
  [WASI, "poll_oneoff"],
  [PROC, "ppoll"],
  [PROC, "tty_openpt"],
  [PROC, "tty_open_peer"],
  [PROC, "tty_ioctl"],
  [PROC, WAIT32],
  [PROC, WAIT64],
  // A program that can have threads lets go of its files when a call is over, and before a handler.
  ["wasi", "thread-spawn"],
  ...EVENTFUL.map((name) => [PROC, name] as const),
  ...WATCHING.map((name) => [FS, name] as const),
  ...Object.values(SOCKET_IMPORTS).map(([module, name]) => [module, name] as const),
]
const PAGE = 65536
/** Where a program has its list of pieces, the answers of the kernel, and its bytes. */
const LIST = 0
/** The count of a read or a write, and the two ends of a pipe. */
export const OUT = 256
const SEEK_OUT = 264
const TIME = 272
const TIME_LEFT = 288
const MASK = 304
const MASK_BYTES = 8
const PENDING = 312
const TAKEN = 320
const INFO = 328
const INFO_BYTES = 24
const LOCK = 352
const LOCK_BYTES = 24
export const PATH = 512
const STATFS_BYTES = 88
const STAT = 1024
/** Where the size, the user and the group are in what `stat` tells. */
const STAT_SIZE = STAT + 32
const [STAT_DEVICE, STAT_FILE, STAT_TYPE, STAT_LINKS] = [0, 8, 16, 24]
const [STAT_MODE, STAT_UID, STAT_GID, STAT_IS_DEVICE] = [68, 72, 76, 88]
/** An entry of a directory has the number of the file and the length of the name in front of that. */
const [ENTRY_FILE, ENTRY_NAME_BYTES, ENTRY_BYTES] = [8, 16, 24]
const COUNT_UNTOUCHED = 0xdead
/** Of a file that `open` makes. */
const FILE_MODE = 0o644
export const BUFFER = 4096
/** What a `poll` asks and hears, each up to the next one or the end of this page. */
export const QUESTIONS = 65536
export const ANSWERS = 131072
const PIECE_BYTES = 8
/** Where the second path of a call begins. */
export const SECOND_PATH = BUFFER + 256
const [MS_PER_SECOND, NS_PER_MS] = [1e3, 1e6]
const NS_PER_SECOND = 1_000_000_000n
/** As a wait of a program says it. */
const FOR_EVER = -1n
/** The memory of a program with threads. */
export const threadsMemory = (pages = 1): WebAssembly.Memory =>
  new WebAssembly.Memory({ initial: pages, maximum: pages, shared: true })
/** So many pages has a program when nobody says more. */
export const PROGRAM_PAGES = 4
const emptied = new Map<number, WebAssembly.Memory>()
/**
 * A memory of so many pages with nothing in it, for tests that make a program at each step. Those run one after the other, so all
 * of them have the same one. To make a new one takes WebKit longer than the step.
 */
export function emptyMemory(pages: number): WebAssembly.Memory {
  const memory = emptied.get(pages) ?? new WebAssembly.Memory({ initial: pages, maximum: pages })
  emptied.set(pages, memory)
  new Uint8Array(memory.buffer).fill(0)
  return memory
}
/** An address and a length. */
export type Piece = readonly [at: number, bytes: number]

/** What a test throws where a program would sleep. */
export class Asleep extends Error {}
/** What `siglongjmp` throws. Of all that comes out of a call only this is the program's own, and it goes on after that. */
export const JUMP = new WebAssembly.Exception(new WebAssembly.Tag({ parameters: [] }), [])
/** Whether a handler jumped out of `call`. */
export function isLeft(call: () => unknown): boolean {
  try {
    call()
    return false
  } catch (error) {
    if (error !== JUMP) throw error
    return true
  }
}

export class Program {
  readonly place: Place
  /** How many calls it may still make before the next look at the clock. */
  readonly budget: WebAssembly.Global
  /** Runs where the program would sleep. The call goes on when it returns. */
  onPark: () => void = () => {
    throw new Asleep("it waits")
  }
  constructor(
    readonly h: Hand,
    pages = PROGRAM_PAGES,
    given?: WebAssembly.Memory,
    /** A JSPI call can resume on the next turn or wait for an explicit wake. */
    promised: boolean | (() => Promise<void>) = false,
    /** To so many pages its memory can grow. */
    most = pages,
    /** For files that somebody has mapped. */
    mapped?: MappedPrograms,
  ) {
    const { world } = h
    const { calls } = world
    const suspend = typeof promised === "function" ? promised : async () => this.onPark()
    const placement = promised
      ? jspiPlacement(calls, suspend)
      : parkPlacement(calls, () => this.onPark())
    this.budget = placement.budget
    const { core } = world.kernel
    if (!(core instanceof RustCore)) throw new Error("missing program bridge")
    const wanted = WANTED.map(([module, name]) => ({ module, name }))
    const outside = { initial: pages, maximum: most }
    this.place = makePlace({ wanted, outside }, world.calls, placement, core, given, mapped)
    this.place.guest.bind(this.place.memory!)
  }
  /** Where its paths begin: a descriptor, or the working directory. */
  from: number = AT_CWD
  /** Who calls, when it isn't the first process. */
  by: Task | undefined
  private get task(): Task {
    return this.by ?? this.h.task
  }
  get view(): DataView {
    return new DataView(this.place.memory!.buffer)
  }
  get bytes(): Uint8Array {
    return new Uint8Array(this.place.memory!.buffer)
  }
  fill(byte: number, bytes = PAGE): void {
    this.bytes.fill(byte, BUFFER, BUFFER + bytes)
  }
  /** Where the list that the next `read` and `write` get is. */
  listAt = LIST
  /** That list. */
  list(...pieces: readonly Piece[]): void {
    pieces.forEach(([at, bytes], index) => {
      this.view.setUint32(this.listAt + index * PIECE_BYTES, at, true)
      this.view.setUint32(this.listAt + index * PIECE_BYTES + 4, bytes, true)
    })
    this.pieces = pieces.length
  }
  private pieces = 0
  /** How many bytes the last call moved, or `undefined` when it did not say. */
  get moved(): number | undefined {
    const count = this.view.getUint32(OUT, true)
    return count === COUNT_UNTOUCHED ? undefined : count
  }
  private begin(module: string, name: string): WebAssembly.ImportValue {
    const { task } = this
    this.place.seat.proc = task
    this.place.beside?.enter(task.slot)
    this.view.setUint32(OUT, COUNT_UNTOUCHED, true)
    return this.place.imports[module]![name] as WebAssembly.ImportValue
  }
  /** A call of a program that gets its answers from promises. */
  promised(name: "fd_read" | "fd_write", fd: number): Promise<number> {
    return this.promising("iiii", this.begin(WASI, name))(fd, this.listAt, this.pieces, OUT)
  }
  promisedRename(from: string, to: string): Promise<number> {
    return this.promising("iiiiii", this.begin(WASI, "path_rename"))(
      this.from,
      ...this.path(from),
      this.from,
      ...this.path(to, SECOND_PATH),
    )
  }
  promisedConnect(fd: number, at: number, bytes: number): Promise<number> {
    const [module, name, signature] = SOCKET_IMPORTS.connect
    return this.promising(signature, this.begin(module, name))(fd, at, bytes)
  }
  promisedIoctl(fd: number, request: Ioctl): Promise<number> {
    return this.promising("iii", this.begin(PROC, "tty_ioctl"))(fd, request, OUT)
  }
  private promising(
    signature: string,
    call: WebAssembly.ImportValue,
  ): (...args: number[]) => Promise<number> {
    return Jspi.promising(wrapped(signature, call, this.place.seat.broken))
  }
  /** `undefined` when the program would sleep. */
  protected call(module: string, name: string, ...args: (number | bigint)[]): number | undefined {
    const call = this.begin(module, name) as unknown as (...args: (number | bigint)[]) => number
    try {
      return call(...args)
    } catch (thrown) {
      const error = causeOf(this.place.seat, thrown)
      if (error instanceof Asleep) return undefined
      throw error
    }
  }
  pipe(flags = 0): number | undefined {
    return this.call(PROC, "pipe2", OUT, flags)
  }
  close(fd: number): number | undefined {
    return this.call(WASI, "fd_close", fd)
  }
  dup(fd: number, target: number, flags = 0): number | undefined {
    return this.call(PROC, "fd_dup", fd, target, flags)
  }
  /** Puts a path where a call finds it. Answers that place, and how long it is. */
  protected path(path: string, where = PATH): Piece {
    return [where, putText(this.bytes, where, path)]
  }
  /** The descriptor that an `open` gives is in `opened` then. */
  open(
    path: string,
    rights: number = RIGHT_READ,
    fdFlags = 0,
    flags = 0,
    follow = FOLLOW,
  ): number | undefined {
    const how = [flags, BigInt(rights), 0n, fdFlags, FILE_MODE, OUT] as const
    return this.call(FS, "path_open_mode", this.from, follow, ...this.path(path), ...how)
  }
  /** `undefined` when the last `open` did not say. */
  get opened(): number | undefined {
    return this.moved
  }
  flock(fd: number, operation: number): number | undefined {
    return this.call(FS, "fd_flock", fd, operation)
  }
  /** A lock on some bytes. With the length 0 it has no end. What `GET` finds is in `found` then. */
  lock(
    fd: number,
    command: number,
    mode: number,
    start: number | bigint = 0,
    length: number | bigint = 0,
    whence: number = Whence.SET,
    out: number = LOCK,
  ): number | undefined {
    this.bytes.fill(0xff, LOCK, LOCK + LOCK_BYTES)
    return this.call(FS, "fd_lock", fd, command, mode, whence, BigInt(start), BigInt(length), out)
  }
  /** The mode, and then the process, the first byte and how many. Nobody writes the rest when there is no such lock. */
  get found(): string {
    const [mode, pid] = [this.view.getInt32(LOCK, true), this.view.getInt32(LOCK + 4, true)]
    const [start, length] = [8, 16].map((at) => this.view.getBigInt64(LOCK + at, true))
    return [mode, pid, start, length].join(" ")
  }
  stat(path: string, where = PATH, follow = FOLLOW): number | undefined {
    this.view.setBigInt64(STAT_SIZE, -1n, true)
    const [at, bytes] = this.path(path, where)
    return this.call(FS, "path_filestat_ext", this.from, follow, at, bytes, STAT, STAT_BYTES)
  }
  /** What a link says of itself. */
  lstat(path: string): number | undefined {
    const NO_FOLLOW = 0
    return this.stat(path, PATH, NO_FOLLOW)
  }
  fdstat(fd: number): number | undefined {
    return this.call(WASI, "fd_fdstat_get", fd, STAT)
  }
  fstat(fd: number): number | undefined {
    return this.call(FS, "fd_filestat_ext", fd, STAT, STAT_BYTES)
  }
  statfs(path: string | number, follow = FOLLOW): number | undefined {
    if (typeof path === "number") return this.call(FS, "fd_statfs", path, BUFFER, STATFS_BYTES)
    return this.call(FS, "path_statfs", this.from, follow, ...this.path(path), BUFFER, STATFS_BYTES)
  }
  chmod(path: string, mode: number): number | undefined {
    const [at, bytes] = this.path(path)
    return this.call(FS, "path_filestat_set_mode", this.from, at, bytes, FOLLOW, mode)
  }
  fchmod(fd: number, mode: number): number | undefined {
    return this.call(FS, "fd_filestat_set_mode", fd, mode)
  }
  access(path: string, mode = 0): number | undefined {
    return this.call(FS, "path_access", this.from, ...this.path(path), mode, FOLLOW)
  }
  /** Another name for a file. Both begin at the same place. */
  link(path: string, name: string): number | undefined {
    const from = [this.from, 0, ...this.path(path)] as const
    return this.call(WASI, "path_link", ...from, this.from, ...this.path(name, SECOND_PATH))
  }
  /** Goes to a place that is so far from the start, the position or the end. */
  seek(fd: number, offset: number, whence: Whence): number | undefined {
    return this.call(WASI, "fd_seek", fd, BigInt(offset), whence, SEEK_OUT)
  }
  /** What a link says, or the errno. */
  readlink(path: string): string | number | undefined {
    const room = PAGE - BUFFER
    const args = [this.from, ...this.path(path), BUFFER, room, OUT] as const
    const errno = this.call(WASI, "path_readlink", ...args)
    if (errno !== 0) return errno
    return String.fromCharCode(...this.bytes.subarray(BUFFER, BUFFER + (this.moved ?? 0)))
  }
  /** The names in an open directory, each with the number of its file, or the errno. */
  names(fd: number): ReadonlyMap<string, number> | number | undefined {
    const errno = this.call(WASI, "fd_readdir", fd, BUFFER, PAGE - BUFFER, 0n, OUT)
    if (errno !== 0) return errno
    const names = new Map<string, number>()
    const end = BUFFER + this.moved!
    for (let at = BUFFER; at < end;) {
      const name = at + ENTRY_BYTES
      const bytes = this.view.getUint32(at + ENTRY_NAME_BYTES, true)
      const text = String.fromCharCode(...this.bytes.subarray(name, name + bytes))
      names.set(text, this.view.getUint32(at + ENTRY_FILE, true))
      at = name + bytes
    }
    return names
  }
  truncate(path: string, size: number): number | undefined {
    return this.call(FS, "path_truncate", this.from, ...this.path(path), BigInt(size))
  }
  mkdir(path: string): number | undefined {
    return this.call(WASI, "path_create_directory", this.from, ...this.path(path))
  }
  /** What the last `stat` or `fstat` said about the file. No two have the same `file`. A device has a number of its own. */
  get facts(): {
    readonly file: string
    readonly type: number
    readonly links: number
    readonly mode: number
    readonly uid: number
    readonly gid: number
    readonly device: number
  } {
    const word = (at: number): number => this.view.getUint32(STAT + at, true)
    return {
      file: `${word(STAT_DEVICE)}:${word(STAT_FILE)}`,
      type: word(STAT_TYPE),
      links: word(STAT_LINKS),
      mode: word(STAT_MODE),
      uid: word(STAT_UID),
      gid: word(STAT_GID),
      device: word(STAT_IS_DEVICE),
    }
  }
  /** Nanoseconds in the last filestat, including a time before the epoch. */
  get fileTimes(): { accessed: bigint; modified: bigint; changed: bigint } {
    const at = (offset: number): bigint => this.view.getBigInt64(STAT + offset, true)
    return { accessed: at(40), modified: at(48), changed: at(56) }
  }
  /** The user and the group that `fstat` names for a descriptor, or its errno. */
  ownerOf(fd: number): string {
    const errno = this.fstat(fd)
    if (errno !== 0) return `errno ${errno}`
    const { uid, gid } = this.facts
    return `${uid}:${gid}`
  }
  /** The size of the file that the last `stat` found, or `undefined` when it did not say. */
  get size(): number | undefined {
    const size = this.view.getBigInt64(STAT_SIZE, true)
    return size === -1n ? undefined : Number(size)
  }
  /** Changes the mask, for the signals whose bits `set` has. The one before that is in `oldMask` then. */
  mask(how: number, set: bigint): number | undefined {
    this.maskToCome = set
    return this.call(PROC, "signal_mask", how, MASK, PENDING)
  }
  /** What the call finds where it takes the mask from. */
  set maskToCome(set: bigint) {
    this.view.setBigUint64(MASK, set, true)
  }
  get oldMask(): bigint {
    return this.view.getBigUint64(PENDING, true)
  }
  /** Waits for a signal with this mask, or with its own one. */
  suspend(set?: bigint, bytes = set === undefined ? 0 : MASK_BYTES): number | undefined {
    this.view.setBigUint64(MASK, set ?? 0n, true)
    return this.call(PROC, "sigsuspend", MASK, bytes)
  }
  /** The signals that wait, as the program sees them. */
  pending(): bigint {
    this.view.setBigUint64(PENDING, -1n, true)
    this.call(PROC, "signal_pending", PENDING)
    return this.view.getBigUint64(PENDING, true)
  }
  /** Waits for one of these signals, for so many nanoseconds or as long as it takes. */
  takeSignal(set: bigint, time?: bigint, asksWho = true): number | undefined {
    this.view.setBigUint64(MASK, set, true)
    this.view.setBigInt64(TIME, (time ?? 0n) / NS_PER_SECOND, true)
    this.view.setInt32(TIME + 8, Number((time ?? 0n) % NS_PER_SECOND), true)
    this.view.setInt32(TAKEN, -1, true)
    this.bytes.fill(0xff, INFO, INFO + INFO_BYTES)
    const [info, until] = [asksWho ? INFO : 0, time === undefined ? 0 : TIME]
    return this.call(PROC, "sigtimedwait", MASK, TAKEN, info, until)
  }
  /** The next signal whose handler is due, or 0. */
  claimSignal(info = INFO): number | undefined {
    this.bytes.fill(0xff, INFO, INFO + INFO_BYTES)
    const signal = this.call(PROC, "claim_signal", info)
    this.view.setInt32(TAKEN, signal ?? -1, true)
    return signal
  }
  /** What it has told: the signal, its code, who sent it, and the status of that child. */
  get taken(): readonly number[] {
    return [TAKEN, INFO, INFO + 4, INFO + 8].map((at) => this.view.getInt32(at, true))
  }
  read(fd: number): number | undefined {
    return this.call(WASI, "fd_read", fd, this.listAt, this.pieces, OUT)
  }
  readAt(fd: number, position: number): number | undefined {
    return this.call(WASI, "fd_pread", fd, this.listAt, this.pieces, BigInt(position), OUT)
  }
  resize(fd: number, size: number): number | undefined {
    return this.call(WASI, "fd_filestat_set_size", fd, BigInt(size))
  }
  allocate(fd: number, offset: number, length: number): number | undefined {
    return this.call(WASI, "fd_allocate", fd, BigInt(offset), BigInt(length))
  }
  write(fd: number): number | undefined {
    return this.call(WASI, "fd_write", fd, this.listAt, this.pieces, OUT)
  }
  writeAt(fd: number, position: number): number | undefined {
    return this.call(WASI, "fd_pwrite", fd, this.listAt, this.pieces, BigInt(position), OUT)
  }
  sync(fd: number): number | undefined {
    return this.call(WASI, "fd_sync", fd)
  }
  datasync(fd: number): number | undefined {
    return this.call(WASI, "fd_datasync", fd)
  }
  /** Its answer is 0, or an errno below that. */
  syncAll(): number | undefined {
    return this.call(FS, "sync")
  }
  /** Sets the position of a file. A function of its own, for loops that are timed. */
  readonly seekTo = (fd: number, position: number): number | undefined =>
    this.call(WASI, "fd_seek", fd, BigInt(position), Whence.SET, SEEK_OUT)
  /** The paths are below open directories. */
  rename(fromDir: number, from: string, toDir: number, to: string): number | undefined {
    const text = new TextEncoder()
    this.bytes.set(text.encode(from), BUFFER)
    this.bytes.set(text.encode(to), SECOND_PATH)
    const [first, second] = [
      [fromDir, BUFFER, from.length],
      [toDir, SECOND_PATH, to.length],
    ] as const
    return this.call(WASI, "path_rename", ...first, ...second)
  }
  /** The same without a net around it, for a stack that is full. The task is the one that called last. */
  get rawWrite(): (fd: number) => number {
    const write = this.place.imports[WASI]!.fd_write as unknown as (...args: number[]) => number
    return (fd) => write(fd, this.listAt, this.pieces, OUT)
  }
  poll(...asked: readonly Asked[]): number | undefined {
    putQuestions(this.view, QUESTIONS, asked)
    return this.call(WASI, "poll_oneoff", QUESTIONS, ANSWERS, asked.length, OUT)
  }
  /** With another signal mask for the time of the call, whose bits `mask` has. */
  ppoll(mask: bigint | undefined, ...asked: readonly Asked[]): number | undefined {
    putQuestions(this.view, QUESTIONS, asked)
    this.view.setBigUint64(MASK, mask ?? 0n, true)
    const at = mask === undefined ? 0 : MASK
    return this.call(PROC, "ppoll", QUESTIONS, ANSWERS, asked.length, OUT, at)
  }
  /** What the last `poll` heard. */
  get heard(): string {
    return answersAt(this.view, ANSWERS, this.moved ?? 0).join(", ")
  }
  /** A call of `runtime_net`, with the places of `socket-steps.ts` for what it needs in the memory. */
  net(name: SocketName, ...args: readonly number[]): number | undefined {
    return this.call(SOCKET_IMPORTS[name][0], name, ...args)
  }
  /** Both sides of a new terminal, or an errno: the one that types and looks, and the one of programs. */
  terminal(flags = 0): readonly [master: number, slave: number] {
    const answers = [this.call(PROC, "tty_openpt", 0, OUT)]
    const master = this.view.getInt32(OUT, true)
    answers.push(this.ioctl(master, Ioctl.TIOCSPTLCK, new Uint8Array(4)))
    answers.push(this.call(PROC, "tty_open_peer", master, flags, OUT))
    if (answers.some((answer) => answer !== 0)) throw new Error(`a terminal: ${answers.join()}`)
    return [master, this.view.getInt32(OUT, true)]
  }
  /** `arg` is a number, or what the call gets a pointer to. The answer is there too, see `told`. */
  ioctl(fd: number, request: Ioctl, arg: number | Uint8Array = OUT): number | undefined {
    if (typeof arg === "number") return this.call(PROC, "tty_ioctl", fd, request, arg)
    this.bytes.set(arg, PATH)
    return this.call(PROC, "tty_ioctl", fd, request, PATH)
  }
  writeText(fd: number, text: string): number | undefined {
    const { written } = new TextEncoder().encodeInto(text, this.bytes.subarray(BUFFER))
    this.list([BUFFER, written])
    return this.write(fd)
  }
  /** What a read of up to so many bytes brings, or how it ended. */
  readText(fd: number, bytes = PAGE): string {
    this.list([BUFFER, bytes])
    const answer = this.read(fd)
    if (answer === undefined) return "waits"
    if (answer !== 0) return `errno ${answer}`
    return new TextDecoder().decode(this.bytes.slice(BUFFER, BUFFER + this.moved!))
  }
  waitid(kind: number, id: number, options: number): number | undefined {
    return this.call(PROC, "waitid", kind, id, options, OUT)
  }
  /** What the clock says, in nanoseconds. */
  clock(clock: Clock): bigint {
    const errno = this.call(WASI, "clock_time_get", clock, 0n, TIME)
    if (errno !== 0) throw new Error(`clock ${clock}: errno ${errno}`)
    return this.view.getBigInt64(TIME, true)
  }
  /** Until a time of the clock, or with `isLong` for so many milliseconds. */
  sleep(clock: Clock, milliseconds: number, isLong: boolean): number | undefined {
    const seconds = Math.floor(milliseconds / MS_PER_SECOND)
    const rest = (milliseconds % MS_PER_SECOND) * NS_PER_MS
    return this.sleepFor(clock, seconds, rest, isLong ? 0 : TIMER_ABSTIME)
  }
  /** The same with seconds, nanoseconds and flags, as a program says it. */
  sleepFor(clock: Clock, seconds: number, rest: number, flags: number): number | undefined {
    this.view.setBigInt64(TIME, BigInt(seconds), true)
    this.view.setInt32(TIME + 8, rest, true)
    this.view.setBigInt64(TIME_LEFT, -1n, true)
    return this.call(PROC, "clock_nanosleep", clock, flags, TIME, TIME_LEFT)
  }
  /** SIGALRM comes once after so many whole seconds. */
  alarm(seconds: number): void {
    const REAL = 0
    const [EVERY, LEFT] = [BUFFER, BUFFER + 16]
    this.bytes.fill(0, EVERY, LEFT + 16)
    this.view.setBigInt64(LEFT, BigInt(seconds), true)
    const errno = this.call(PROC, "itimer_set", REAL, EVERY, 0)
    if (errno !== 0) throw new Error(`alarm: ${errno}`)
  }
  /** The last call of a thread. */
  endThread(): number | undefined {
    return this.call(PROC, "thread_exit")
  }
  /** Lists names into the buffer, those behind `cookie`. `moved` says how many bytes they take. */
  readdir(fd: number, bytes = PAGE - BUFFER, cookie = 0): number | undefined {
    return this.call(WASI, "fd_readdir", fd, BUFFER, bytes, BigInt(cookie), OUT)
  }
  startThread(argument: number): number | undefined {
    return this.call("wasi", "thread-spawn", argument)
  }
  /** Waits until another thread wakes `address`, while the word there is `expected`. The time is in nanoseconds. */
  waitAt(address: number, expected = 0, timeout = FOR_EVER): number | undefined {
    return this.call(PROC, WAIT32, address, expected, timeout, 0)
  }
  /** The same for 64 bits. */
  waitAtLong(address: number, expected: bigint, timeout = FOR_EVER): number | undefined {
    return this.call(PROC, WAIT64, address, expected, timeout, 0)
  }
  /** Wakes up to `count` threads that wait there, and answers how many. */
  wakeAt(address: number, count: number): number {
    const { beside, seat } = this.place
    seat.proc = this.task
    beside.enter(this.task.slot)
    return beside.wake(address, count, 0)
  }
  /** Milliseconds that the last sleep did not get, or `undefined` when it did not say. */
  get left(): number | undefined {
    const seconds = this.view.getBigInt64(TIME_LEFT, true)
    if (seconds === -1n) return undefined
    return Number(seconds) * MS_PER_SECOND + this.view.getInt32(TIME_LEFT + 8, true) / NS_PER_MS
  }
}
