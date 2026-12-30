/**
 * The system calls of the joined kernel. Process and descriptor rows are in the kernel's tables, names and
 * bytes in the file store, and every Worker changes both itself.
 */
import {
  AT_CWD, BLOCK, type Calls, type ChildEvent, type DirEntry, type ExecRequest, type FdStat, type FileAction, FileActionKind, GONE, NO_LIMIT, type PollEntry, type SignalInfo, type SpawnRequest, Stat, type StringBlock,
} from "../abi/calls.ts"
import { ofShared } from "../../../store/clock.ts"
import { writeStat } from "../abi/imports.ts"
import { BYTES_PER_CALL, type Note, type Seat } from "../abi/placement.ts"
import {
  Access, CHANGEABLE_FLAGS, EACCES, EAGAIN, EBADF, EFAULT, EINTR, EINVAL, EISDIR, ENFILE, ENOENT, ENOSPC, ENOSYS, ENOTDIR, ENOTTY, EPERM, EPIPE, ESPIPE, ESRCH, FdFlag, FT_CHAR, FT_DIR, FT_UNKNOWN, Open, SAVING_FLAGS, Signal, SignalMode, WaitId, WaitOption, Whence,
} from "../abi/wire.ts"
import { handles, handling, isAskedToEnd } from "../../core/handling.ts"
import { type DirSink, Errno, FileType, newStat, OpenFlag, ROOT_INO } from "../files/src/store.ts"
import { blocksOf, COMPUTED, LONGEST_PATH } from "../files/src/shared/layout.ts"
import { type Room, RoomKind } from "../files/src/shared/disk-state.ts"
import { May, TEXT_LIMIT, Who } from "../files/src/shared/lookup.ts"
import { OPEN_FILE, Proc } from "../late/proc.ts"
import { type Beside, type Fast, makeFast, type NodeCalls, NOT_THERE, type OpenDevice } from "./core/fast.ts"
import { Device, FileSystem, readDevice } from "./devices.ts"
import type { Files } from "./files.ts"
import { ringAlarm } from "./kernel/alarms.ts"
import { codeOf, valueOf } from "./kernel/child-status.ts"
import { INIT_PID, parentPid } from "./kernel/first.ts"
import { Disposition, type Kernel, MaskChange, WaitEvent, WaitFor } from "./kernel/kernel.ts"
import { descriptorsIn, Errno as ProcErrno, exited, F, FD_CLOEXEC, FD_PREOPEN, FILE_ACCESS, FILE_BASE, FILE_FLAGS, FILE_PATH_ONLY, FileKind, isStored, MAX_SIGNAL, NONE, P, Signal as Sig, T, TERMIOS_WORDS } from "./kernel/layout.ts"
import { modules } from "./modules.ts"
import { fchdir } from "./more-calls.ts"
import { host } from "./program.ts"
import type { SystemImage } from "./system-image.ts"
import { ForRoom, type Task } from "./task.ts"
import type { Unfinished } from "./unfinished.ts"

/** What `kill` calls all processes but the caller and number 1. */
export const EVERYBODY = -1
const SLASH = 47
/** Following a path of this many bytes takes as long as a short call. */
const PATH_PER_CALL = 128
/** So does asking after this many descriptors. */
const POLLED_PER_CALL = 8
const EVERY_RIGHT = May.READ | May.WRITE | May.SEARCH
const RLIMIT_NPROC = 6
const RLIMIT_NOFILE = 7
/** Linux's limits have the numbers from 0 to 15. */
const LAST_LIMIT = 15
const UNLIMITED = [NO_LIMIT, NO_LIMIT] as const
export const SPACE_CHILD_STOP = 0x100
export const SPACE_CHILD_WAIT = 0x200
/** `SignalMode.CRITICAL_ENTER` of a program that is about to call `vfork`. */
const ENTER_VFORK = SignalMode.CRITICAL_ENTER | 0x400

const TERMINAL_RDEV = 0x8800
function fileSystemOf(kind: FileKind): FileSystem {
  if (kind === FileKind.Terminal) return FileSystem.TERMINALS
  return kind === FileKind.PipeRead || kind === FileKind.PipeWrite ? FileSystem.PIPES : FileSystem.OTHERS
}
enum Ioctl {
  TCGETS = 0x5401,
  TCSETS = 0x5402,
  TCSETSW = 0x5403,
  TCSETSF = 0x5404,
  TIOCSCTTY = 0x540e,
  TIOCGPGRP = 0x540f,
  TIOCSPGRP = 0x5410,
  TIOCGWINSZ = 0x5413,
  FIONREAD = 0x541b,
}
const TERMIOS_BYTES = TERMIOS_WORDS * Int32Array.BYTES_PER_ELEMENT
/** Bytes behind the pointer, where it is not a `termios`. */
const SHORT_ARGUMENT: Readonly<Record<number, number>> = { [Ioctl.TIOCSCTTY]: 0, [Ioctl.TIOCGPGRP]: 4, [Ioctl.TIOCSPGRP]: 4, [Ioctl.TIOCGWINSZ]: 8 }
/** libc's flags for `open`: those of Preview 1's descriptors, its other ones from bit 12 on, and libc's own above them. */
export enum LibcOpen {
  FDFLAGS = 0x1f,
  OFLAGS_SHIFT = 12,
  OFLAGS = 0xf,
  NOFOLLOW = 0x01000000,
  EXEC = 0x02000000,
  READ = 0x04000000,
  PATH = 0x08000000,
  WRITE = 0x10000000,
  CLOEXEC = 0x20000000,
  NOCTTY = 0x40000000,
}
/** Both open only the name, as in libc's `openat`. */
const PATH_ONLY = LibcOpen.PATH | LibcOpen.EXEC
/** Preview 1's flags for `open`, with those that Waffle adds. */
function openFlagsOf(oflags: number): number {
  return ((oflags >> LibcOpen.OFLAGS_SHIFT) & LibcOpen.OFLAGS) | (oflags & PATH_ONLY ? Open.PATH : 0)
    | (oflags & LibcOpen.CLOEXEC ? Open.CLOEXEC : 0) | (oflags & LibcOpen.NOCTTY ? Open.NOCTTY : 0)
}
/** Code for Linux names no access when it only reads, because `O_RDONLY` is 0 there. */
function accessOfFlags(oflags: number): number {
  const access = (oflags & LibcOpen.READ ? Access.READ : 0) | (oflags & LibcOpen.WRITE ? Access.WRITE : 0)
  return access || Access.READ
}

/** Preview 1 has no number for a FIFO. */
const shownType = (type: number): number => (type === FileType.FIFO ? FileType.UNKNOWN : type)
function eventsOf(options: number): number {
  return (options & WaitOption.EXITED ? WaitEvent.Ended : 0) | (options & WaitOption.STOPPED ? WaitEvent.Stopped : 0) | (options & WaitOption.CONTINUED ? WaitEvent.Continued : 0)
}
function waitFor(idtype: number): WaitFor {
  if (idtype === WaitId.PID) return WaitFor.Pid
  return idtype === WaitId.PGID ? WaitFor.Group : WaitFor.Any
}

/** The calls on a kind of file that a module beside the kernel looks after. */
export interface FileCalls {
  /** The Preview 1 file type. */
  readonly type: number
  read(p: Task, file: number, into: Uint8Array, nonblocking: boolean): number
  /** For a kind that has places: reads there and leaves the position of the open file as it is. Without it `pread` answers `ESPIPE`. */
  readAt?(p: Task, file: number, into: Uint8Array, position: number): number
  /** `goesOn` when the program's call has more to write than `from`. */
  write(p: Task, file: number, from: Uint8Array, nonblocking: boolean, goesOn: boolean): number
  /** Writes at a place, as `readAt` reads. Without it `pwrite` answers `ESPIPE`. */
  writeAt?(p: Task, file: number, from: Uint8Array, position: number): number
  ioctl?(p: Task, file: number, request: number, arg: number, view: DataView): number
  /** How many bytes wait to be read, for a kind that does not answer `ioctl` itself. */
  unread?(file: number): number
  /** A write of up to PIPE_BUF bytes arrives as one. */
  readonly isWhole?: boolean
  /** Device number, mode, group and the like, for `stat`. */
  describe?(file: number, out: Stat): void
  /** What its link in `/proc/self/fd` says. */
  name?(file: number): string
}
/** Starting and ending programs, which is the Worker's business. */
export interface Lifecycle {
  exec(p: Task, request: ExecRequest): number
  spawn(p: Task, request: SpawnRequest): number
  /** A signal has ended the `spawn` that this process waited in. */
  leaveSpawn(p: Task): void
  forkReserve(p: Task): number
  /** It controls a terminal, as a shell with a prompt does, so it will fork for the first command. */
  willFork(p: Task): void
  spawnThread(p: Task, argument: number): number
  cpuTime(p: Task, all: boolean): number
  /** Whether the program has had its turn. */
  tick(p: Task): number
  readonly meteredCalls: number
}

/** `SI_TKILL`. */
export const FROM_THREAD = -6
/** The number that libc gives the signal of `pthread_cancel`. */
export const LIBC_CANCEL = 34
const CANCEL_BIT = 1n << BigInt(LIBC_CANCEL - 1)
/** The tables have signals 1 to 31, each at the bit of its number, and that one at bit 0. A guest's mask starts at bit 0. */
const toBits = (set: bigint): number => (Number(set & 0x7fffffffn) << 1) | (set & CANCEL_BIT ? 1 : 0)
const fromBits = (bits: number): bigint => BigInt(bits >>> 1) | (bits & 1 ? CANCEL_BIT : 0n)
const toTables = (signal: number): number => (signal === LIBC_CANCEL ? Sig.CANCEL : signal)
const fromTables = (signal: number): number => (signal === (Sig.CANCEL as number) ? LIBC_CANCEL : signal)

export class CombinedCalls implements Calls<Task>, Beside {
  private readonly out = new Int32Array(2)
  private readonly found = newStat()
  private readonly stated = new Stat()
  /** Calls and data that may still pass before the next look at the clock. */
  private credit = 0
  /** `/proc`, as this Worker sees it. */
  readonly proc: Proc
  /** Count a call that takes long as so many. The host sets it. */
  charge: (units: number) => void = () => {}
  /** Children of this Worker that have ended but not left yet. */
  leaving = 0
  /** By file kind, from `FIRST_ADDED_KIND` on, and by device number. */
  readonly added: (FileCalls | undefined)[] = []
  readonly devices = new Map<number, OpenDevice>()
  /** By device number: what is so for the device, whatever its name in the file store says. */
  readonly deviceStats = new Map<number, (out: Stat) => void>()
  /** By the type of the file in the store. */
  readonly nodes: (NodeCalls | undefined)[] = []
  /** The descriptor plus one, when the last `open` is only over after what `FINISH_OPEN` does, and 0 otherwise. */
  halfOpen = 0
  /** Those who start programs from outside and take what these print within the write, by their process. See `Launch.atOnce`. */
  readonly atOnce = new Map<number, () => void>()

  readonly fast: Fast
  constructor(
    readonly kernel: Kernel,
    readonly files: Files,
    readonly image: SystemImage,
    private readonly lifecycle: Lifecycle,
    /** See `makeFast`. */
    step?: () => void,
  ) {
    this.fast = makeFast(kernel, files, this, step)
    kernel.handles = files
    this.proc = new Proc(kernel, files)
    this.proc.nameOfOpen = (file) => this.added[kernel.fileWord(file, F.Kind)]?.name?.(file)
    files.computed = this.proc
    files.onWait = (slot) => {
      kernel.waitForDisk(slot)
      return kernel.parkedAt
    }
    files.questions.note = (slot) => void kernel.blockUntil(slot)
    for (const add of modules.calls) add(this)
  }

  // Turns

  gone(p: Task): boolean {
    // A program's start function runs before its instance has a process.
    if (host.calling) return false
    if (p.alarm !== Infinity) this.ring(p)
    return p.over !== undefined || this.kernel.isEnding(p.slot)
  }
  /** Every wait and every loop check asks `gone` first, so an alarm needs no timer of its own. */
  private ring(p: Task): void {
    if (performance.now() >= p.alarm) p.alarm = ringAlarm(this.kernel, p.slot)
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
        const wasWoken = this.kernel.endWaitAt(slot)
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
          if (wasWoken) this.kernel.wakeAgain(slot)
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

  // Files of the store and their rows

  /** Where a relative path starts, see `keepCwd`. */
  cwd(p: Task): number {
    const file = this.keepCwd(p) - 1
    const handle = this.kernel.fileWord(file, F.Target)
    return this.files.outsideFrom(file, handle) || this.files.inoOf(handle)
  }
  /**
   * The working directory, as a row plus one. Another thread may leave it at any moment, and a lookup keeps the one that it
   * has begun in, also when it waits and is made again. That is so on Linux too. A process with one thread pays nothing.
   */
  keepCwd(p: Task): number {
    if (!p.threaded) return this.kernel.proc(p.home, P.Cwd)
    // First what the call has kept: the thread that has left the directory since may have ended.
    const kept = this.keptCwd(p)
    if (kept !== 0) return kept
    return this.kernel.hasThreads(p.slot) ? this.keepFile(p, AT_CWD) + 1 : this.kernel.proc(p.home, P.Cwd)
  }
  /** The one that the call has kept already, or 0. */
  keptCwd(p: Task): number {
    return (p.uses.find(({ fd }) => fd === AT_CWD)?.file ?? NONE) + 1
  }
  /** While a spawned child is prepared, its parent, whose call that is. */
  caller: Task | undefined
  /** What follows may answer `BLOCK`, up to `files.waited`. */
  mayWait(p: Task): void {
    this.files.waiter = (this.caller ?? p).slot
  }
  /** A long path counts as several calls. So does what the links say that this call followed, or the one before it. */
  followed(length: number): void {
    const { who } = this.files.paths
    const bytes = Math.min(length, LONGEST_PATH) + who[Who.LINKED]!
    who[Who.LINKED] = 0
    if (bytes > PATH_PER_CALL) this.charge(bytes / PATH_PER_CALL)
  }
  /** The directory where a path starts, or -errno. What follows is done for this process, and may have to wait. */
  base(p: Task, dirfd: number, path: string): number {
    this.mayWait(p)
    this.followed(path.length)
    const first = path.charCodeAt(0)
    if (first === SLASH) return this.fast.base(p.slot, dirfd, first, 0)
    if (dirfd === AT_CWD) return this.fast.base(p.slot, dirfd, first, this.keepCwd(p))
    const file = this.fileOf(p, dirfd)
    return file < 0 ? -EBADF : this.fast.base(p.slot, dirfd, first, file + 1)
  }
  actFor(slot: number): void {
    this.files.actFor(this.kernel.proc(slot, P.Uid), this.kernel.proc(slot, P.Gid), slot)
  }
  /** Start with a directory to work in. The host does this for the first program. */
  enter(slot: number, ino: number, path: string): number {
    this.actFor(slot)
    return this.withRoom(() => this.enterOnce(slot, ino, path))
  }
  private enterOnce(slot: number, ino: number, path: string): number {
    const { files, kernel } = this
    files.begin()
    const file = kernel.freeFile(slot)
    if (file < 0) return files.abort(-ENFILE)
    const flags = OpenFlag.DIRECTORY | OpenFlag.PATH
    const found = files.find(ino, path, true)
    const refused = found < 0 ? found : files.refusal(found, flags)
    if (refused < 0) return files.abort(refused)
    // Working in a directory takes the right to search it, not to list it.
    if (!files.maySearch(found)) return files.abort(-EACCES)
    const handle = files.newHandle(found, flags, file + 1)
    if (handle === 0) return files.abort(-ENFILE)
    kernel.workIn(slot, file, handle)
    return files.end()
  }
  chdir(p: Task, path: string): number {
    this.mayWait(p)
    return this.files.waited(this.enter(p.home, path.charCodeAt(0) === SLASH ? ROOT_INO : this.cwd(p), path))
  }
  getcwd(p: Task): string | number {
    return this.files.pathOf(this.files.inoOf(this.kernel.fileWord(this.kernel.proc(p.home, P.Cwd) - 1, F.Target)))
  }

  open(p: Task, dirfd: number, path: string, follow: boolean, oflags: number, access: number, fdflags: number, mode: number): number {
    const dir = this.base(p, dirfd, path)
    return this.files.waited(dir < 0 ? dir : this.openIn(p, dir, path, follow, oflags, access, fdflags, mode))
  }
  /** `/proc/self/fd/N` of a pipe or terminal is that open file itself, while a stored file is opened anew. */
  reopen(slot: number, access: number, cloexec: boolean): number {
    const { kernel, proc: { opened } } = this
    // Linux lets a process open the pipe of another one too. That would need a row that both have.
    if (opened.slot !== slot) return -EACCES
    const allowed = kernel.fileWord(opened.file, F.Flags) >> FILE_ACCESS
    return (allowed & access) === access ? kernel.dup(slot, opened.fd, 0, false, cloexec) : -EACCES
  }
  openIn({ home }: { readonly home: number }, dir: number, path: string, follow: boolean, oflags: number, access: number, fdflags: number, mode: number, fdBits = 0): number {
    return this.untilThere(() => this.openOnce(home, dir, path, follow, oflags, access, fdflags, mode, fdBits))
  }
  private openOnce(home: number, dir: number, path: string, follow: boolean, oflags: number, access: number, fdflags: number, mode: number, fdBits: number): number {
    const { paths } = this.files
    const length = paths.put(path)
    return length < 0 ? length : this.fast.openPath(home, paths.text, TEXT_LIMIT, dir, 0, length, follow ? 1 : 0, oflags, access, fdflags, mode, fdBits)
  }
  /**
   * The call of the thread `slot` keeps the program that its Worker has open as `opened`, so that another Worker can read that
   * very file, see `Kernel.keepProgram`. It takes no descriptor. Answers 0, or why it can't be.
   */
  keepProgram(slot: number, opened: number): number {
    this.letGoOfKept(slot)
    const { files, kernel } = this
    files.begin()
    const file = kernel.freeFile(slot)
    if (file < 0) return files.abort(-ENFILE)
    const handle = files.newHandle(files.inoOf(opened), OpenFlag.PATH, file + 1)
    if (handle === 0) return files.abort(-ENFILE)
    kernel.keepProgram(slot, file, handle)
    return files.end()
  }
  /** What `openPath` could not do because the contents of this file have to come first. */
  wanted = 0
  private untilThere(open: () => number): number {
    for (;;) {
      const result = this.withRoom(open)
      if (result !== NOT_THERE) return result
      const errno = this.bringContents(this.wanted)
      if (errno < 0) return errno
    }
  }
  /** Tries `change` again when it found no room, after others were saved to make some, or needed names that only the disk had. */
  withRoom(change: () => number): number {
    return this.files.withRoom(0, change, undefined)
  }
  /** 0 when a file has its contents. `BLOCK` while they come from the page, or while the disk makes room for them. `EIO` when nobody knows them. */
  bringContents(ino: number): number {
    const { files, image } = this
    const source = files.sourceOf(ino)
    // Somebody else was faster.
    if (!source) return 0
    const program = image.find(source)
    if (program !== NONE) return files.fillContents(ino, source, image.bytesOf(program))
    return files.waiter < 0 ? -Errno.IO : files.askContents(files.waiter, ino, source)
  }
  close(p: Task, fd: number): number {
    return this.kernel.close(p.home, fd)
  }

  /**
   * The row of the open file behind a descriptor, or below zero. In a process with threads another one may close it at
   * any moment, and then the row and the handle can be somebody else's. So the file stays until the call is over, also
   * while it waits, and a call that is made again gets the same one. That is so on Linux too. The import lets go of it,
   * see `holding`. Other processes pay nothing for that.
   */
  fileOf(p: Task, fd: number): number {
    // `AT_CWD` stands for the working directory, but only where a path starts.
    if (fd < 0) return NONE
    if (!p.threaded) return this.kernel.file(p.home, fd)
    const known = p.uses.find((use) => use.fd === fd)
    return known ? known.file : this.madeFile(p, fd)
  }
  /** The same for a descriptor that this call has made itself. When another thread has closed the one that the call began with, it can have that number. */
  madeFile(p: Task, fd: number): number {
    return p.threaded && this.kernel.hasThreads(p.slot) ? this.keepFile(p, fd) : this.kernel.file(p.home, fd)
  }
  private keepFile(p: Task, fd: number): number {
    if (p.uses.length === 0) this.letGoOfKept(p.slot)
    const file = this.kernel.useFile(p.slot, fd)
    if (file >= 0) p.uses.push({ fd, file })
    return file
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
  /**
   * For the time of a handler, whose calls use files of their own. Answers what to do after it. A call that begins anew
   * looks its descriptors up anew, as on Linux. One that has moved some bytes goes on only in the same open file. If its
   * descriptor means another one by now, it gets none, and ends with what it has moved. Linux runs no handler there.
   */
  putDown(p: Task, hasMoved: boolean): () => void {
    const before = hasMoved ? p.uses.map(({ fd, file }) => ({ fd, mark: file < 0 ? NONE : this.kernel.markFile(file) })) : []
    this.letGo(p, 0)
    return () => {
      for (const { fd, mark } of before) this.pickUp(p, fd, mark)
    }
  }
  private pickUp(p: Task, fd: number, mark: number): void {
    const file = fd === AT_CWD ? this.keepCwd(p) - 1 : this.fileOf(p, fd)
    if (file >= 0 && this.kernel.fileWord(file, F.Mark) === mark) return
    this.letGo(p, 0)
    p.uses.push({ fd, file: NONE })
  }

  /** The row behind a descriptor that can be used with `access`, or -EBADF. */
  private row(p: Task, fd: number, access: number): number {
    const file = this.fileOf(p, fd)
    if (file < 0) return -EBADF
    const flags = this.kernel.fileWord(file, F.Flags)
    if (flags & FILE_PATH_ONLY || !((flags >> FILE_ACCESS) & access)) return -EBADF
    return file
  }
  /**
   * Whether somebody else may move the position of `file` at the same time: another process or another thread. For a thread
   * that is not the first, that is always so: its Worker may be told to stop, and then nothing keeps the files of the process.
   */
  private isShared(p: Task, file: number): boolean {
    return p.slot !== p.home || this.kernel.fileWord(file, F.Refs) > 1 || this.kernel.hasThreads(p.slot)
  }
  /** Whether a short write in several pieces has to arrive as one. */
  isPipe(p: Task, fd: number): boolean {
    const file = this.fileOf(p, fd)
    if (file < 0) return false
    const kind: FileKind = this.kernel.fileWord(file, F.Kind)
    return kind === FileKind.PipeWrite || this.added[kind]?.isWhole === true
  }
  read(p: Task, fd: number, into: Uint8Array): number {
    this.moves(into.length)
    const file = this.row(p, fd, Access.READ)
    return file < 0 ? file : this.readFile(p, file, into)
  }
  private readFile(p: Task, file: number, into: Uint8Array): number {
    const { kernel, files } = this
    const object = kernel.fileWord(file, F.Target)
    const nonblocking = (kernel.fileWord(file, F.Flags) & FdFlag.NONBLOCK) !== 0
    switch (kernel.fileWord(file, F.Kind) as FileKind) {
      case FileKind.Regular: {
        files.waiter = p.slot
        return files.waited(files.readNext(object, into, p.isWatched || this.isShared(p, file)))
      }
      case FileKind.PipeRead:
        return kernel.readPipe(p.slot, object, nonblocking, into)
      case FileKind.Terminal:
        return kernel.readPipe(p.slot, kernel.terminalWord(object, T.Input), nonblocking, into)
      case FileKind.Directory:
        return -EISDIR
      case FileKind.Image: {
        const all = this.image.bytesOf(kernel.fileWord(file, F.Aux) - 1)
        const at = files.advance(object, all.length, into.length, this.isShared(p, file))
        const bytes = all.subarray(at, at + into.length)
        into.set(bytes)
        return bytes.length
      }
      case FileKind.Device:
        return readDevice(kernel.fileWord(file, F.Aux), into)
      case FileKind.Computed:
        this.actFor(p.home)
        return this.proc.read(object, into)
    }
    return this.added[kernel.fileWord(file, F.Kind)]?.read(p, file, into, nonblocking) ?? -EBADF
  }
  write(p: Task, fd: number, from: Uint8Array, goesOn = false): number {
    this.moves(from.length)
    const file = this.row(p, fd, Access.WRITE)
    return file < 0 ? file : this.writeFile(p, file, from, goesOn)
  }
  private writeFile(p: Task, file: number, from: Uint8Array, goesOn: boolean): number {
    const { kernel, files } = this
    const object = kernel.fileWord(file, F.Target)
    switch (kernel.fileWord(file, F.Kind) as FileKind) {
      case FileKind.Regular: {
        files.waiter = p.slot
        p.saves = (kernel.fileWord(file, F.Flags) & SAVING_FLAGS) !== 0
        return files.waited(files.writeNext(object, from))
      }
      case FileKind.PipeWrite:
        return this.writePipe(p, object, file, from)
      case FileKind.Terminal:
        return this.writePipe(p, kernel.terminalWord(object, T.Output), file, from)
      case FileKind.Device:
        return kernel.fileWord(file, F.Aux) === Device.FULL ? -ENOSPC : from.length
      case FileKind.Computed:
        return this.proc.write(p.home, object, from)
    }
    return this.added[kernel.fileWord(file, F.Kind)]?.write(p, file, from, (kernel.fileWord(file, F.Flags) & FdFlag.NONBLOCK) !== 0, goesOn) ?? -EBADF
  }
  private writePipe(p: Task, pipe: number, file: number, from: Uint8Array): number {
    const { kernel } = this
    const n = kernel.writePipe(p.slot, pipe, (kernel.fileWord(file, F.Flags) & FdFlag.NONBLOCK) !== 0, from)
    return n === -EPIPE ? this.brokenPipe(p) : n
  }
  /** Nobody can read what a program writes. */
  brokenPipe(p: Task): number {
    // As on Linux, it is for the thread that wrote.
    this.kernel.tell(p.slot, this.kernel.proc(p.slot, P.Thread), Signal.PIPE)
    return this.gone(p) ? GONE : -EPIPE
  }
  seek(p: Task, fd: number, offset: number, whence: number): number {
    const file = this.fileOf(p, fd)
    return file < 0 ? -EBADF : this.seekFile(p, file, offset, whence)
  }
  private seekFile(p: Task, file: number, offset: number, whence: number): number {
    const { kernel, files } = this
    const kind: FileKind = kernel.fileWord(file, F.Kind)
    if (!isStored(kind)) return -ESPIPE
    // As on Linux, `/dev/null` and the like stay at 0.
    if (kind === FileKind.Device) return 0
    return files.seek(kernel.fileWord(file, F.Target), offset, whence, this.isShared(p, file))
  }
  private fill(out: Stat): number {
    const { found } = this
    const device = found.type === FileType.CHAR
    out.dev = FileSystem.FILES + found.volume
    out.ino = found.ino
    out.fifo = found.type === FileType.FIFO
    out.type = out.fifo ? FileType.UNKNOWN : found.type
    out.mode = found.mode
    out.nlink = found.nlink
    out.uid = found.uid
    out.gid = found.gid
    out.size = found.size
    out.blocks = blocksOf(found.size)
    out.rdev = device ? found.aux : 0
    for (let i = 0; i < out.times.length; i++) out.times[i] = found.times[i]!
    if (device) this.deviceStats.get(found.aux)?.(out)
    return 0
  }
  fstat(p: Task, fd: number, out: Stat): number {
    const file = this.fileOf(p, fd)
    if (file < 0) return -EBADF
    if ((this.kernel.fileWord(file, F.Kind) as FileKind) === FileKind.Computed) this.actFor(p.home)
    return this.statRow(file, out)
  }
  /** What `fstat` says of a row, whoever has it open. */
  statRow(file: number, out: Stat): number {
    const { kernel, files } = this
    const kind: FileKind = kernel.fileWord(file, F.Kind)
    const object = kernel.fileWord(file, F.Target)
    const handle = kernel.handleOf(file)
    if (handle !== 0) return files.fstat(handle, this.found) || this.fill(out)
    const added = this.added[kind]
    const pipe = kind !== FileKind.Terminal && !added
    out.dev = fileSystemOf(kind)
    // In Rust both ends of a pipe are one file, and a name in `/dev/fd` has to lead to the same one.
    out.ino = 1 + (pipe && kernel.core ? object : file)
    out.type = added?.type ?? (pipe ? FT_UNKNOWN : FT_CHAR)
    out.fifo = pipe
    out.mode = 0o600
    out.nlink = 1
    out.uid = pipe ? kernel.fileWord(file, F.Uid) : 0
    out.gid = pipe ? kernel.fileWord(file, F.Gid) : 0
    out.size = pipe ? kernel.held(object) : 0
    out.blocks = 0
    out.rdev = pipe || added ? 0 : TERMINAL_RDEV + object
    out.times.fill(0)
    added?.describe?.(file, out)
    return 0
  }
  fdstat(p: Task, fd: number, out: FdStat): number {
    // libc asks for the rights of the current directory before it opens a relative path.
    if (fd === AT_CWD) {
      out.type = FT_DIR
      out.flags = 0
      out.hasPosition = true
      out.access = Access.READ | Access.WRITE
      return 0
    }
    const { kernel, files } = this
    const file = this.fileOf(p, fd)
    if (file < 0) return -EBADF
    const kind: FileKind = kernel.fileWord(file, F.Kind)
    const flags = kernel.fileWord(file, F.Flags)
    out.type = this.added[kind]?.type ?? (kind === FileKind.Terminal ? FT_CHAR : FT_UNKNOWN)
    out.hasPosition = isStored(kind)
    if (isStored(kind)) out.type = shownType(files.typeOf(files.inoOf(kernel.fileWord(file, F.Target))))
    out.flags = flags & FILE_FLAGS
    out.access = (flags >> FILE_ACCESS) & (Access.READ | Access.WRITE)
    return 0
  }
  setFlags(p: Task, fd: number, flags: number): number {
    const file = this.fileOf(p, fd)
    if (file < 0) return -EBADF
    this.kernel.change(this, this.setFlagsLocked, file, flags)
    return 0
  }
  private setFlagsLocked(file: number, flags: number): void {
    const { kernel, files } = this
    if (isStored(kernel.fileWord(file, F.Kind))) files.setAppend(kernel.fileWord(file, F.Target), (flags & FdFlag.APPEND) !== 0)
    kernel.set(FILE_BASE + file * F.WORDS + F.Flags, (kernel.fileWord(file, F.Flags) & ~CHANGEABLE_FLAGS) | flags)
  }
  truncate(p: Task, fd: number, size: number): number {
    const file = this.row(p, fd, Access.WRITE)
    const kind: FileKind = file < 0 ? FileKind.Free : this.kernel.fileWord(file, F.Kind)
    if (kind !== FileKind.Regular && kind !== FileKind.Computed) return -EINVAL
    this.mayWait(p)
    return this.files.waited(this.files.truncate(this.kernel.fileWord(file, F.Target), size))
  }
  setTimes(p: Task, fd: number, atime: bigint | undefined, mtime: bigint | undefined): number {
    const file = this.fileOf(p, fd)
    if (file < 0 || !isStored(this.kernel.fileWord(file, F.Kind))) return -EBADF
    this.actFor(p.home)
    return this.files.utimes(this.kernel.fileWord(file, F.Target), atime, mtime)
  }
  /** Directory entries after `cookie`, until `sink` is full. */
  list(p: Task, fd: number, cookie: number, sink: DirSink): number {
    const file = this.fileOf(p, fd)
    if (file < 0) return -EBADF
    if ((this.kernel.fileWord(file, F.Kind) as FileKind) !== FileKind.Directory) return -ENOTDIR
    this.mayWait(p)
    return this.files.waited(this.files.readdir(this.kernel.fileWord(file, F.Target), cookie, (name, ino, type, next) => sink(name, ino, shownType(type), next)))
  }
  readdir(p: Task, fd: number, cookie: number, out: DirEntry): number {
    let count = 0
    const result = this.list(p, fd, cookie, (name, ino, type, next) => {
      if (count++ > 0) return false
      out.name = name
      out.ino = ino
      out.type = type
      out.next = next
      return true
    })
    return result < 0 ? result : Math.min(count, 1)
  }
  preopen(p: Task, fd: number): string | undefined {
    return this.kernel.fdWord(p.home, fd) & FD_PREOPEN ? "/" : undefined
  }
  dup(p: Task, fd: number, target: number, exact: boolean, cloexec: boolean): number {
    return this.kernel.dup(p.home, fd, target, exact, cloexec)
  }
  cloexec(p: Task, fd: number, mode: number): number {
    const word = this.kernel.fdWord(p.home, fd)
    if (!word) return -EBADF
    if (mode === 2) return word & FD_CLOEXEC ? 1 : 0
    return this.kernel.setCloexec(p.home, fd, mode === 1)
  }
  pipe(p: Task, flags: number): number {
    const pair = this.kernel.pipe(p.home, (flags & 1) !== 0)
    return typeof pair === "number" ? pair : pair[0] | (pair[1] << 16)
  }
  ioctl(p: Task, fd: number, request: number, arg: number, view: DataView): number {
    const file = this.fileOf(p, fd)
    return file < 0 ? -EBADF : this.control(p, file, request, arg, view)
  }
  private control(p: Task, file: number, request: number, arg: number, view: DataView): number {
    const { kernel } = this
    const kind: FileKind = kernel.fileWord(file, F.Kind)
    const added = this.added[kind]
    if (added?.ioctl) return added.ioctl(p, file, request, arg, view)
    if (request === (Ioctl.FIONREAD as number)) {
      let unread: number | undefined
      if (kind === FileKind.PipeRead) unread = kernel.change(kernel, kernel.readable, kernel.fileWord(file, F.Target))
      else if (kind === FileKind.PipeWrite) unread = kernel.held(kernel.fileWord(file, F.Target))
      else unread = added?.unread?.(file)
      if (unread === undefined) return -ENOTTY
      if (arg + 4 > view.byteLength) return -EFAULT
      view.setInt32(arg, unread, true)
      return 0
    }
    if (kind !== FileKind.Terminal) return -ENOTTY
    const terminal = kernel.fileWord(file, F.Target)
    if (arg + (SHORT_ARGUMENT[request] ?? TERMIOS_BYTES) > view.byteLength) return -EFAULT
    switch (request) {
      case Ioctl.TCGETS:
        new Uint8Array(view.buffer, arg, TERMIOS_BYTES).set(new Uint8Array(kernel.termios(terminal).buffer))
        return 0
      case Ioctl.TCSETS:
      case Ioctl.TCSETSW:
      case Ioctl.TCSETSF:
        kernel.setTermios(terminal, new Int32Array(new Uint8Array(view.buffer, arg, TERMIOS_BYTES).slice().buffer))
        return 0
      case Ioctl.TIOCSCTTY:
        kernel.setProc(p.home, P.Terminal, terminal + 1)
        return 0
      case Ioctl.TIOCGPGRP:
        view.setInt32(arg, kernel.terminalWord(terminal, T.Foreground), true)
        return 0
      case Ioctl.TIOCSPGRP:
        kernel.setTerminalWord(terminal, T.Foreground, view.getInt32(arg, true))
        this.lifecycle.willFork(p)
        return 0
      case Ioctl.TIOCGWINSZ:
        view.setUint16(arg, kernel.terminalWord(terminal, T.Rows), true)
        view.setUint16(arg + 2, kernel.terminalWord(terminal, T.Columns), true)
        view.setUint32(arg + 4, 0, true)
        return 0
    }
    return -EINVAL
  }
  poll(p: Task, entries: readonly PollEntry[], deadlineMs: number, isMasked: boolean): number {
    this.credit -= entries.length / POLLED_PER_CALL
    const ready = this.kernel.poll(p.slot, entries, performance.now() >= deadlineMs, p.hears)
    if (ready > 0 || (ready === 0 && !(isMasked && this.deliverable(p)))) return ready
    p.deadline = Math.min(deadlineMs, ofShared(this.kernel.soonest))
    return BLOCK
  }

  // Saving

  /** `BLOCK` until everything that was changed before this call is on the disk. */
  sync(p: Task): number {
    const { files } = this
    if (files.isLost) return -Errno.IO
    if (!files.isDurable) return 0
    if (p.ticket === 0) {
      if (files.isClean()) return 0
      p.ticket = files.askSync()
    }
    const result = files.synced(p.ticket, p.slot)
    if (result !== BLOCK) p.ticket = 0
    return result
  }
  fsync(p: Task, fd: number): number {
    // The disk was asked already, and a handler may have closed the file since.
    if (p.ticket !== 0) return this.sync(p)
    const file = this.fileOf(p, fd)
    if (file < 0) return -EBADF
    return isStored(this.kernel.fileWord(file, F.Kind)) ? this.sync(p) : -EINVAL
  }
  /** The write of `p` takes no more bytes than `length`. `BLOCK` until they are on the disk, if it `saves`. */
  saveWritten(p: Task, length: number): number {
    if (!p.saves) return 0
    const result = length > 0 ? this.sync(p) : 0
    if (result !== BLOCK) p.saves = false
    return result
  }

  // Paths

  stat(p: Task, dirfd: number, path: string, follow: boolean, out: Stat): number {
    const dir = this.base(p, dirfd, path)
    const result = dir < 0 ? dir : this.files.stat(dir, path, follow, this.found)
    const errno = this.files.waited(result)
    if (errno === 0) return this.fill(out)
    return result === OPEN_FILE ? this.statRow(this.proc.opened.file, out) : errno
  }
  /** The room of the volume that a name leads to. */
  room(p: Task, dirfd: number, path: string, follow: boolean, out: Room): number {
    const dir = this.base(p, dirfd, path)
    const result = dir < 0 ? dir : this.files.stat(dir, path, follow, this.found)
    const errno = this.files.waited(result)
    if (errno === 0) this.files.room(this.found.volume, out)
    return result === OPEN_FILE ? this.roomOfRow(this.proc.opened.file, out) : errno
  }
  /** The same for an open file. */
  roomOf(p: Task, fd: number, out: Room): number {
    const file = this.fileOf(p, fd)
    return file < 0 ? -EBADF : this.roomOfRow(file, out)
  }
  roomOfRow(file: number, out: Room): number {
    const { kernel, files } = this
    const handle = kernel.handleOf(file)
    if (handle === 0) {
      out.kind = this.placeOf(kernel.fileWord(file, F.Kind))
      out.blocks = out.free = out.available = out.files = out.freeFiles = 0
      return 0
    }
    const errno = files.fstat(handle, this.found)
    if (errno === 0) files.room(this.found.volume, out)
    return errno
  }
  private placeOf(kind: FileKind): RoomKind {
    if (kind === FileKind.PipeRead || kind === FileKind.PipeWrite) return RoomKind.PIPES
    const type = this.added[kind]?.type ?? FT_CHAR
    if (type === FT_CHAR) return RoomKind.TERMINALS
    return type === FT_UNKNOWN ? RoomKind.OTHER : RoomKind.SOCKETS
  }
  /** For what the tables alone do not know, see `Fast.stat`. */
  statTo(p: Task, dirfd: number, path: string, follow: boolean, view: DataView, out: number): number {
    return this.stat(p, dirfd, path, follow, this.stated) || writeStat(view, out, this.stated, true)
  }
  /** Asks the mode and the owner that `stat` shows, also those of an open pipe or terminal by its name in `/proc`. */
  access(p: Task, dirfd: number, path: string, mode: number, follow: boolean): number {
    const { stated } = this
    return this.stat(p, dirfd, path, follow, stated) || (this.files.mayUse(stated, mode & EVERY_RIGHT) ? 0 : -EACCES)
  }
  mkdir(p: Task, dirfd: number, path: string, mode: number): number {
    const dir = this.base(p, dirfd, path)
    return this.files.waited(dir < 0 ? dir : this.files.mkdir(dir, path, mode & ~this.kernel.proc(p.home, P.Umask)))
  }
  rmdir(p: Task, dirfd: number, path: string): number {
    const dir = this.base(p, dirfd, path)
    return this.files.waited(dir < 0 ? dir : this.files.rmdir(dir, path))
  }
  unlink(p: Task, dirfd: number, path: string): number {
    const dir = this.base(p, dirfd, path)
    return this.files.waited(dir < 0 ? dir : this.files.unlink(dir, path))
  }
  rename(p: Task, fromFd: number, from: string, toFd: number, to: string): number {
    const source = this.base(p, fromFd, from)
    const target = source < 0 ? source : this.base(p, toFd, to)
    return this.files.waited(target < 0 ? target : this.files.rename(source, from, target, to))
  }
  link(p: Task, fromFd: number, from: string, follow: boolean, toFd: number, to: string): number {
    const source = this.base(p, fromFd, from)
    const target = source < 0 ? source : this.base(p, toFd, to)
    const result = target < 0 ? target : this.files.link(source, from, target, to, follow)
    // A pipe or terminal is in no folder, so no folder is on the same volume.
    return this.files.waited(result === OPEN_FILE ? -Errno.XDEV : result)
  }
  symlink(p: Task, target: string, dirfd: number, path: string): number {
    const dir = this.base(p, dirfd, path)
    return this.files.waited(dir < 0 ? dir : this.files.symlink(target, dir, path))
  }
  readlink(p: Task, dirfd: number, path: string): string | number {
    const dir = this.base(p, dirfd, path)
    // An empty path is the link that `dirfd` was opened as, with `O_PATH`.
    if (path === "" && dir >= 0) return this.ownLink(dir)
    const target = dir < 0 ? dir : this.files.readlink(dir, path)
    const errno = this.files.waited(typeof target === "number" ? target : 0)
    return errno < 0 ? errno : target
  }
  private ownLink(ino: number): string | number {
    const { files, proc } = this
    let text: string | number = -EINVAL
    const errno = files.waited(files.withNames(() => {
      text = ino >= COMPUTED ? proc.readLink(ino) : -EINVAL
      return typeof text === "number" ? text : 0
    }))
    return errno < 0 ? errno : text
  }
  chmod(p: Task, dirfd: number, path: string, _follow: boolean, mode: number): number {
    const dir = this.base(p, dirfd, path)
    return this.files.waited(dir < 0 ? dir : this.files.chmod(dir, path, mode & 0o7777))
  }
  umask(p: Task, mask: number): number {
    const old = this.kernel.proc(p.home, P.Umask)
    if (mask !== old) this.kernel.setProc(p.home, P.Umask, mask)
    return old
  }

  // Processes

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
  private slotOf(p: Task, pid: number): number {
    return pid === 0 || pid === p.pid ? p.home : this.kernel.find(pid)
  }
  getpgid(p: Task, pid: number): number {
    const slot = this.slotOf(p, pid)
    return slot < 0 ? -ESRCH : this.kernel.proc(slot, P.Group)
  }
  setpgid(p: Task, pid: number, pgid: number): number {
    if (pgid < 0) return -EINVAL
    const slot = this.slotOf(p, pid)
    return slot < 0 ? -ESRCH : this.kernel.setpgid(p.home, slot, pgid)
  }
  setsid(p: Task): number {
    return this.kernel.setsid(p.home)
  }
  getsid(p: Task, pid: number): number {
    const slot = this.slotOf(p, pid)
    return slot < 0 ? -ESRCH : this.kernel.proc(slot, P.Session)
  }
  kill(p: Task, pid: number, signal: number): number {
    if (signal < 0 || signal > MAX_SIGNAL) return -EINVAL
    if (pid === INIT_PID && this.kernel.find(pid) < 0) return signal === 0 ? 0 : -EPERM
    const result = pid === EVERYBODY ? this.kernel.signalEverybody(signal, p.home) : this.kernel.kill(pid || p.pid, signal, p.home)
    return this.gone(p) ? GONE : result
  }
  killGroup(p: Task, pgid: number, signal: number): number {
    if (signal < 0 || signal > MAX_SIGNAL) return -EINVAL
    const result = this.kernel.killGroup(pgid || this.kernel.proc(p.home, P.Group), signal, p.home)
    return this.gone(p) ? GONE : result
  }
  reboot(p: Task, command: number): number {
    const result = this.kernel.reboot(command)
    return this.gone(p) ? GONE : result
  }
  exit(p: Task, code: number): number {
    p.over ??= exited(code)
    return GONE
  }
  waitid(p: Task, idtype: number, id: number, options: number, out: ChildEvent): number {
    if (!(options & (WaitOption.EXITED | WaitOption.STOPPED | WaitOption.CONTINUED))) return -EINVAL
    const which = waitFor(idtype)
    const result = this.kernel.wait(p.slot, which, id, !(options & WaitOption.NOHANG), this.out, (options & WaitOption.NOWAIT) !== 0, eventsOf(options))
    p.forChild = result === BLOCK
    if (result < 0) return result
    const status = this.out[1]!
    out.pid = this.out[0]!
    out.code = out.pid === 0 ? 0 : codeOf(status)
    out.status = out.pid === 0 ? 0 : valueOf(status)
    return 0
  }
  sleep(p: Task, deadlineMs: number): number {
    if (performance.now() >= deadlineMs) return 0
    p.deadline = deadlineMs
    return this.kernel.blockUntil(p.slot)
  }
  exec(p: Task, request: ExecRequest): number {
    return this.lifecycle.exec(p, request)
  }
  spawn(p: Task, request: SpawnRequest): number {
    return this.lifecycle.spawn(p, request)
  }
  /** The row of the child, or why there is none. */
  spawnChild(p: Task, { beginsSession, group, signalMask, signalDefault }: SpawnRequest): number {
    const mask = signalMask === undefined ? undefined : toBits(signalMask)
    // The signal of `pthread_cancel` has no handler that a child could have.
    const defaults = toBits(signalDefault & ~CANCEL_BIT)
    return this.kernel.spawnChild(p.slot, { beginsSession, group, mask, defaults })
  }
  forkReserve(p: Task): number {
    return this.lifecycle.forkReserve(p)
  }
  forkResume(p: Task): number {
    return p.forkResult
  }
  /** One `posix_spawn` file action, in the child. */
  act(p: Task, action: FileAction, by: Unfinished): number {
    switch (action.kind) {
      case FileActionKind.OPEN:
        return this.openAt(p, action, by)
      case FileActionKind.CLOSE:
        // As on Linux, one that is not open is no error.
        this.close(p, action.fd)
        return 0
      case FileActionKind.CLOSEFROM:
        if (action.fd < 0) return -EBADF
        for (let fd = action.fd; fd < this.kernel.fdHigh(p.home); fd++) this.close(p, fd)
        return 0
      case FileActionKind.DUP2:
        if (action.source === action.fd) return this.kernel.core?.clearCloseOnExec(p.slot, action.fd) ?? this.cloexec(p, action.fd, 0)
        return this.dup(p, action.source, action.fd, true, false)
      case FileActionKind.CHDIR:
        return this.workIn(p, action.path, by)
      case FileActionKind.FCHDIR:
        return this.kernel.core?.fchdir(p.slot, action.fd) ?? fchdir(this, p, action.fd)
    }
  }
  /** `chdir` for a process that runs no program yet. */
  workIn(p: Task, path: string, by: Unfinished): number {
    return this.kernel.core?.chdir(p.slot, path, by) ?? this.chdir(p, path)
  }
  private openAt(p: Task, { fd, path, oflags, mode }: FileAction & { kind: FileActionKind.OPEN }, by: Unfinished): number {
    // First, because `path` may be `/dev/fd/9`, and the room for descriptors may be just enough. The next tries of the same action must
    // leave it alone: by then it can be the file that this one has opened.
    if (!this.kernel.core?.isEmptying(by)) this.close(p, fd)
    const follow = (oflags & LibcOpen.NOFOLLOW) === 0
    const flags = openFlagsOf(oflags)
    const access = accessOfFlags(oflags)
    const fdFlags = oflags & LibcOpen.FDFLAGS
    const permissions = mode & 0o7777
    const opened = this.kernel.core?.open(p.slot, path, { flags, access, follow, fdFlags, mode: permissions }, by)
      ?? this.open(p, AT_CWD, path, follow, flags, access, fdFlags, permissions)
    // The child does not wait for the other end of a FIFO, and nobody else may do it for this one.
    this.halfOpen = 0
    if (opened < 0 || opened === fd) return opened
    const moved = this.dup(p, opened, fd, true, false)
    this.close(p, opened)
    return moved
  }
  getLimit(p: Task, which: number): readonly [bigint, bigint] {
    const { kernel } = this
    if (which === RLIMIT_NOFILE) return [BigInt(descriptorsIn(kernel.proc(p.home, P.FileLimit))), BigInt(descriptorsIn(kernel.proc(p.home, P.FileLimitHard)))]
    if (which === RLIMIT_NPROC) return [BigInt(kernel.at.processes), BigInt(kernel.at.processes)]
    return p.limits.get(which) ?? UNLIMITED
  }
  setLimit(p: Task, which: number, soft: bigint, hard: bigint): number {
    if (soft > hard || which > LAST_LIMIT) return -EINVAL
    if (hard > this.getLimit(p, which)[1]) return -EPERM
    if (which !== RLIMIT_NOFILE) {
      p.limits.set(which, [soft, hard])
      return 0
    }
    // They are small, because no hard limit rises.
    this.kernel.setProc(p.home, P.FileLimit, Number(soft))
    this.kernel.setProc(p.home, P.FileLimitHard, Number(hard))
    return 0
  }

  // Threads

  /** Another thread, which begins with `argument`. Answers its number. */
  spawnThread(p: Task, argument: number): number {
    return this.lifecycle.spawnThread(p, argument)
  }
  /** The number by which other processes would know a thread of this one. */
  threadId(p: Task, thread = 0): number {
    const slot = thread === 0 ? p.slot : this.kernel.threadOf(p.slot, thread)
    return slot < 0 ? -ProcErrno.SRCH : this.kernel.proc(slot, P.Pid)
  }
  tell(p: Task, thread: number, signal: number): number {
    if (signal < 0 || (signal > MAX_SIGNAL && signal !== LIBC_CANCEL) || thread < 1) return -EINVAL
    const result = this.kernel.tell(p.slot, thread, toTables(signal))
    return this.gone(p) ? GONE : result
  }
  /** The thread runs only the end of libc's own code from now on. */
  retire(p: Task): number {
    if (p.slot === p.home || this.gone(p)) return -ProcErrno.SRCH
    this.kernel.hideThread(p.slot)
    return 0
  }
  /** Waits until another thread wakes `address`, unless `same` says that the value there has changed. */
  waitAt(p: Task, address: number, same: () => boolean, deadlineMs: number): number {
    const result = this.kernel.waitAt(p.slot, address, same, performance.now() >= deadlineMs)
    if (result === BLOCK) p.deadline = deadlineMs
    return result
  }
  endWaitAt(p: Task): void {
    this.kernel.endWaitAt(p.slot)
  }
  wakeAt(p: Task, address: number, count: number): number {
    return this.kernel.wakeAt(p.slot, address, count)
  }
  /** Milliseconds that this thread has computed, or with `all` its whole process. */
  cpuTime(p: Task, all: boolean): number {
    return this.lifecycle.cpuTime(p, all)
  }

  // Signals

  signal(p: Task, signal: number, mode: number): number {
    const { kernel } = this
    if (signal === 0) return this.signalZero(p, mode)
    if (signal < 0 || signal > Signal.MAX) return -EINVAL
    // The tables have no room for real-time signals, and nothing sends them.
    const real = signal <= MAX_SIGNAL || signal === LIBC_CANCEL
    switch (mode & SignalMode.MASK) {
      case SignalMode.DEFAULT:
      case SignalMode.IGNORE:
      case SignalMode.HANDLE: {
        const result = real ? kernel.dispose(p.home, toTables(signal), mode & SignalMode.MASK as number, (mode & SPACE_CHILD_WAIT) !== 0, (mode & SPACE_CHILD_STOP) !== 0) : 0
        return this.gone(p) ? GONE : result
      }
      case SignalMode.RAISE:
        return real ? this.tell(p, kernel.proc(p.slot, P.Thread), signal) : -ENOSYS
      case SignalMode.QUERY:
        return real ? kernel.disposition(p.home, toTables(signal)) : Disposition.Default
      case SignalMode.ABORT:
        p.over ??= signal
        return GONE
    }
    return -EINVAL
  }
  /**
   * The modes that are about no signal in particular, as `handleSignalZero` has them. After a dispatching exit the
   * gate around this call runs the handlers that are due. It answers 1 when a call was cut short meanwhile and may be
   * made again, unless one of those handlers says no.
   */
  private signalZero(p: Task, mode: number): number {
    const { kernel } = this
    p.borrowed = mode === ENTER_VFORK
    switch ((p.borrowed ? SignalMode.CRITICAL_ENTER : mode) as SignalMode) {
      case SignalMode.CRITICAL_ENTER:
        kernel.critical(p.slot, 1)
        return 0
      case SignalMode.CRITICAL_EXIT:
        // The answer and not a later look, because from here on the signal counts as handled.
        return kernel.critical(p.slot, -1) || !this.gone(p) ? 0 : GONE
      case SignalMode.CRITICAL_EXIT_DISPATCH:
        return this.endCritical(p)
      case SignalMode.DEFAULT:
        return fromTables(this.take(p))
    }
    return -EINVAL
  }
  private endCritical(p: Task): number {
    const { kernel } = this
    kernel.critical(p.slot, -1)
    if (this.gone(p)) return GONE
    if (!p.restarts || kernel.proc(p.slot, P.Critical) > 0) return 0
    p.restarts = false
    return 1
  }
  cutShort(p: Task, restarts: boolean): boolean {
    if (!this.kernel.isPutOff(p.slot)) return false
    p.restarts = restarts
    return true
  }
  signalMask(p: Task): bigint {
    return fromBits(this.kernel.proc(p.slot, P.Blocked))
  }
  setSignalMask(p: Task, how: number, set: bigint): number {
    if (how > MaskChange.Set) return -EINVAL
    this.kernel.changeMask(p.slot, how, toBits(set))
    return this.gone(p) ? GONE : 0
  }
  suspendSignals(p: Task, set: bigint | undefined): number {
    const result = this.kernel.suspend(p.slot, set === undefined ? undefined : toBits(set))
    return this.gone(p) ? GONE : result
  }
  wouldHoldBack(p: Task, mask?: bigint): boolean {
    return !host.calling && this.kernel.wouldHoldBack(p.slot, mask === undefined ? undefined : toBits(mask))
  }
  maskDuring(p: Task, set: bigint): void {
    this.kernel.suspend(p.slot, toBits(set))
  }
  putMaskAside({ slot }: Task): (() => void) | undefined {
    const { kernel } = this
    if (!kernel.proc(slot, P.Suspended)) return undefined
    const saved = kernel.proc(slot, P.SavedMask)
    kernel.setSuspended(slot, 0, saved)
    return () => kernel.setSuspended(slot, 1, saved)
  }
  endSuspend(p: Task): number {
    this.kernel.endSuspend(p.slot)
    return this.gone(p) ? GONE : -EINTR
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
  private take(p: Task): number {
    const signal = this.kernel.claimSignal(p.slot)
    handles(p, signal)
    return signal
  }
  claim(p: Task, out: SignalInfo): number {
    const signal = this.take(p)
    this.describeSignal(p, signal, out)
    return fromTables(signal)
  }
  /** Who sent a signal, as far as that is known. */
  describeSignal(p: Task, signal: number, out: SignalInfo): void {
    out.code = out.pid = out.status = 0
    if (signal !== 0 && this.kernel.isFromThread) {
      out.code = FROM_THREAD
      out.pid = p.pid
    }
    if (signal !== (Sig.CHLD as number)) return
    const status = this.kernel.proc(p.home, P.ChildStatus)
    out.pid = this.kernel.proc(p.home, P.ChildPid)
    out.code = codeOf(status)
    out.status = valueOf(status)
  }
}

export { EAGAIN }
