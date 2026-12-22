/**
 * The system calls of the joined kernel. Process and descriptor rows are in the kernel's tables, names and
 * bytes in the file store, and every Worker changes both itself.
 */
import {
  BLOCK, type Calls, type ChildEvent, type DirEntry, type ExecRequest, type FdStat, type FileAction, FileActionKind, GONE, type PollEntry, type SignalInfo, type SpawnRequest, type Stat, type StringBlock,
} from "../abi/calls.ts"
import {
  Access, ChildCode, EACCES, EAGAIN, EBADF, EINTR, EINVAL, EISDIR, ENOENT, ENOSPC, ENOSYS, ENOTDIR, ENOTTY, ENXIO, EPERM, EPIPE, ESPIPE, FdFlag, FT_CHAR, FT_DIR, FT_UNKNOWN, Open, Signal, SignalMode, WaitId, WaitOption, Whence,
} from "../abi/wire.ts"
import { type DirSink, Errno, FileType, newStat, OpenFlag, ROOT_INO } from "../files/src/store.ts"
import type { Files } from "./files.ts"
import { Disposition, type Kernel, MaskChange, WaitFor } from "./kernel/kernel.ts"
import { Errno as ProcErrno, exited, F, FD_CLOEXEC, FD_PREOPEN, FILE_ACCESS, FILE_FLAGS, FILE_PATH_ONLY, FileKind, isStored, MAX_FDS, MAX_PROCS, MAX_SIGNAL, P, Signal as Sig, T } from "./kernel/layout.ts"
import { host } from "./program.ts"
import type { SystemImage } from "./system-image.ts"
import type { Task } from "./task.ts"

/** `AT_FDCWD` in Waffle's libc. */
const AT_CWD = -2
/** How much data costs as much of a program's turn as one call. */
const BYTES_PER_CALL = 16384
const RANDOM_CHUNK = 65536
const EXEC_BITS = 0o111
const RLIMIT_NPROC = 6
const RLIMIT_NOFILE = 7
const UNLIMITED: readonly [number, number] = [Infinity, Infinity]
const SPACE_CHILD_WAIT = 0x200
/** `/dev/tty` was opened, which stands for the terminal of the process. Never an errno. */
const OWN_TERMINAL = -0x20000
/** `SignalMode.CRITICAL_ENTER` of a program that is about to call `vfork`. */
const ENTER_VFORK = SignalMode.CRITICAL_ENTER | 0x400

export enum Device {
  NULL = 0x103,
  ZERO = 0x105,
  FULL = 0x107,
  RANDOM = 0x108,
  URANDOM = 0x109,
  TTY = 0x500,
}
const TERMINAL_RDEV = 0x8800
enum Ioctl {
  TCGETS = 0x5401,
  TCSETS = 0x5402,
  TCSETSW = 0x5403,
  TCSETSF = 0x5404,
  TIOCSCTTY = 0x540e,
  TIOCGPGRP = 0x540f,
  TIOCSPGRP = 0x5410,
  TIOCGWINSZ = 0x5413,
}
/** libc's `posix_spawn` flags: the Preview 1 ones above bit 12, the access mode above those. */
enum LibcOpen {
  OFLAGS_SHIFT = 12,
  READ = 0x04000000,
  WRITE = 0x10000000,
}

function kindOf(type: number, aux: number): FileKind {
  if (type === FileType.DIR) return FileKind.Directory
  if (type === FileType.CHAR) return FileKind.Device
  return aux > 0 ? FileKind.Image : FileKind.Regular
}
function waitFor(idtype: number): WaitFor {
  if (idtype === WaitId.PID) return WaitFor.Pid
  return idtype === WaitId.PGID ? WaitFor.Group : WaitFor.Any
}

/** Starting and ending programs, which is the Worker's business. */
export interface Lifecycle {
  exec(p: Task, request: ExecRequest): number
  spawn(p: Task, request: SpawnRequest): number
  forkReserve(p: Task): number
  spawnThread(p: Task, argument: number): number
  cpuTime(p: Task, all: boolean): number
  /** Whether the program has had its turn. */
  tick(p: Task): number
  readonly meteredCalls: number
}

/** `SI_TKILL`. */
const FROM_THREAD = -6
/** The number that libc gives the signal of `pthread_cancel`. */
const LIBC_CANCEL = 34
const CANCEL_BIT = 1n << BigInt(LIBC_CANCEL - 1)
/** The tables have signals 1 to 31, each at the bit of its number, and that one at bit 0. A guest's mask starts at bit 0. */
const toBits = (set: bigint): number => (Number(set & 0x7fffffffn) << 1) | (set & CANCEL_BIT ? 1 : 0)
const fromBits = (bits: number): bigint => BigInt(bits >>> 1) | (bits & 1 ? CANCEL_BIT : 0n)
const toTables = (signal: number): number => (signal === LIBC_CANCEL ? Sig.CANCEL : signal)
const fromTables = (signal: number): number => (signal === (Sig.CANCEL as number) ? LIBC_CANCEL : signal)

export class CombinedCalls implements Calls<Task> {
  private readonly out = new Int32Array(2)
  private readonly found = newStat()
  /** Calls and data that may still pass before the next look at the clock. */
  private credit = 0
  /** Children of this Worker that have ended but not left yet. */
  leaving = 0
  /** Told about every write to a pipe or terminal here, as soon as it is done. For measuring: see `Launch.atOnce`. */
  onOutput: ((pipe: number) => void) | undefined

  constructor(
    readonly kernel: Kernel,
    readonly files: Files,
    readonly image: SystemImage,
    private readonly lifecycle: Lifecycle,
  ) {
    kernel.handles = files
    files.onWait = (slot) => void kernel.waitForDisk(slot)
  }

  // Turns

  gone(p: Task): boolean {
    if (p.alarm !== Infinity) this.ring(p)
    return p.over !== undefined || this.kernel.proc(p.slot, P.Kill) !== 0
  }
  /** Every wait and every loop check asks `gone` first, so an alarm needs no timer of its own. */
  private ring(p: Task): void {
    const now = performance.now()
    if (now < p.alarm) return
    p.alarm = p.alarmEvery > 0 ? now + p.alarmEvery : Infinity
    this.kernel.kill(p.pid, Signal.ALRM)
  }
  inherited(p: Task): readonly number[] {
    return p.inherited
  }
  /** Never while the kernel calls a program's helpers: no handler may run there, and nothing can suspend. */
  deliverable(p: Task): boolean {
    return !host.calling && this.kernel.deliverable(p.slot)
  }
  spent(p: Task): boolean {
    if (this.credit > 0 || host.calling) return false
    // A call that is over asks once more before it waits, so the answer has to stay the same until then.
    if (this.lifecycle.tick(p) === BLOCK) return true
    this.credit = this.lifecycle.meteredCalls || Infinity
    return false
  }
  tick(p: Task): number {
    return this.lifecycle.tick(p)
  }

  // Files of the store and their rows

  private cwd(p: Task): number {
    return this.files.inoOf(this.kernel.fileWord(this.kernel.proc(p.home, P.Cwd) - 1, F.Object))
  }
  /** The directory where a path starts. What follows is done for this process. */
  base(p: Task, dirfd: number, path: string): number {
    this.actFor(p.home)
    if (path.charCodeAt(0) === 47) return ROOT_INO
    if (dirfd === AT_CWD) return this.cwd(p)
    const file = this.fileOf(p, dirfd)
    if (file < 0) return -EBADF
    if (!isStored(this.kernel.fileWord(file, F.Kind))) return this.letGo(p, -ENOTDIR)
    return this.letGo(p, this.files.inoOf(this.kernel.fileWord(file, F.Object)))
  }
  actFor(slot: number): void {
    this.files.actFor(this.kernel.proc(slot, P.Uid), this.kernel.proc(slot, P.Gid))
  }
  /** Start with a directory to work in. The host does this for the first program. */
  enter(slot: number, ino: number, path: string): number {
    const { files, kernel } = this
    this.actFor(slot)
    // Working in a directory takes the right to search it, not to list it.
    return files.openFor(ino, path, OpenFlag.DIRECTORY | OpenFlag.PATH, 0, {
      room: () => kernel.roomToWork(),
      attach: (found, handle) => (files.maySearch(found) ? kernel.attachCwd(slot, handle) : -EACCES),
      get row() { return kernel.openingRow },
    })
  }
  chdir(p: Task, path: string): number {
    return this.enter(p.home, this.cwd(p), path)
  }
  getcwd(p: Task): string | number {
    return this.files.pathOf(this.cwd(p))
  }

  open(p: Task, dirfd: number, path: string, follow: boolean, oflags: number, access: number, fdflags: number, mode: number): number {
    const named = openName(path)
    if (named !== NO_NAME && follow) return this.reopen(p, named, access, (oflags & Open.CLOEXEC) !== 0)
    const dir = this.base(p, dirfd, path)
    if (dir < 0) return dir
    return this.openIn(p, dir, path, follow, oflags, access, fdflags, mode)
  }
  /** Another descriptor for the same open file, as on FreeBSD and macOS: they share the position. */
  private reopen(p: Task, fd: number, access: number, cloexec: boolean): number {
    const file = this.kernel.file(p.home, fd)
    if (file < 0) return -ENOENT
    const allowed = this.kernel.fileWord(file, F.Flags) >> FILE_ACCESS
    return (allowed & access) === access ? this.dup(p, fd, 0, false, cloexec) : -EACCES
  }
  /** The descriptor, the row and the handle come to be in one change, together with a new file. */
  openIn({ home }: { readonly home: number }, dir: number, path: string, follow: boolean, oflags: number, access: number, fdflags: number, mode: number, fdBits = 0): number {
    const { files, kernel } = this
    const flags = (oflags & (Open.CREAT | Open.DIRECTORY | Open.EXCL | Open.TRUNC | Open.PATH))
      | (access & Access.READ ? OpenFlag.READ : 0) | (access & Access.WRITE ? OpenFlag.WRITE : 0)
      | (fdflags & FdFlag.APPEND ? OpenFlag.APPEND : 0) | (follow ? 0 : OpenFlag.NOFOLLOW)
    const descriptor = fdBits | (oflags & Open.CLOEXEC ? FD_CLOEXEC : 0)
    const bits = (fdflags & FILE_FLAGS) | (access << FILE_ACCESS)
    const attach = (ino: number, handle: number): number => {
      const type = files.typeOf(ino)
      const aux = type === FileType.DIR ? 0 : files.auxOf(ino)
      if (type === FileType.CHAR && aux === Device.TTY && !(oflags & Open.PATH)) return OWN_TERMINAL
      return kernel.attach(home, kindOf(type, aux), handle, aux, bits | (oflags & Open.PATH ? FILE_PATH_ONLY : 0), descriptor)
    }
    const fd = files.openFor(dir, path, flags, mode & ~kernel.proc(home, P.Umask), { room: () => kernel.roomToOpen(home), attach, get row() { return kernel.openingRow } })
    if (fd === OWN_TERMINAL) {
      const terminal = kernel.proc(home, P.Terminal) - 1
      return terminal < 0 ? -ENXIO : kernel.openTerminal(home, terminal, descriptor, bits)
    }
    return fd >= 0 && access & Access.WRITE ? this.ownBytes(home, fd) : fd
  }
  /** A file of the system image that was opened for writing gets bytes of its own. */
  private ownBytes(slot: number, fd: number): number {
    const { files, kernel } = this
    const file = kernel.file(slot, fd)
    if ((kernel.fileWord(file, F.Kind) as FileKind) !== FileKind.Image) return fd
    const errno = files.materialize(kernel.fileWord(file, F.Object), this.image.bytesOf(kernel.fileWord(file, F.Aux) - 1))
    if (errno === 0) kernel.becomeRegular(file)
    else kernel.close(slot, fd)
    return errno || fd
  }
  close(p: Task, fd: number): number {
    return this.kernel.close(p.home, fd)
  }

  /**
   * The row of the open file behind a descriptor, or below zero. In a process with threads another one may close it at
   * any moment, and then the row and the handle can be somebody else's. So the file stays until `letGo`, as on Linux.
   * Other processes pay nothing for that.
   */
  fileOf(p: Task, fd: number): number {
    if (!p.threaded || !this.kernel.hasThreads(p.slot)) return this.kernel.file(p.home, fd)
    p.uses = this.kernel.useFile(p.slot, fd)
    return p.uses
  }
  /** The call that used it is over. `result` is the call's, which is easier to write this way. */
  letGo(p: Task, result: number): number {
    if (p.uses < 0) return result
    p.uses = -1
    this.kernel.releaseFile(p.slot)
    return result
  }

  /** The row behind a descriptor that can be used with `access`, or -EBADF. */
  private row(p: Task, fd: number, access: number): number {
    const file = this.fileOf(p, fd)
    if (file < 0) return -EBADF
    const flags = this.kernel.fileWord(file, F.Flags)
    if (flags & FILE_PATH_ONLY || !((flags >> FILE_ACCESS) & access)) return -EBADF
    return file
  }
  private isShared(file: number): boolean {
    return this.kernel.fileWord(file, F.Refs) > 1
  }
  isPipe(p: Task, fd: number): boolean {
    const file = this.kernel.file(p.home, fd)
    return file >= 0 && (this.kernel.fileWord(file, F.Kind) as FileKind) === FileKind.PipeWrite
  }
  read(p: Task, fd: number, into: Uint8Array): number {
    this.credit -= 1 + into.length / BYTES_PER_CALL
    const file = this.row(p, fd, Access.READ)
    return this.letGo(p, file < 0 ? file : this.readFile(p, file, into))
  }
  private readFile(p: Task, file: number, into: Uint8Array): number {
    const { kernel, files } = this
    const object = kernel.fileWord(file, F.Object)
    const nonblocking = (kernel.fileWord(file, F.Flags) & FdFlag.NONBLOCK) !== 0
    switch (kernel.fileWord(file, F.Kind) as FileKind) {
      case FileKind.Regular: {
        files.waiter = p.slot
        const n = files.readNext(object, into, this.isShared(file))
        files.waiter = -1
        return n
      }
      case FileKind.PipeRead:
        return kernel.readPipe(p.slot, object, nonblocking, into)
      case FileKind.Terminal:
        return kernel.readPipe(p.slot, kernel.terminalWord(object, T.Input), nonblocking, into)
      case FileKind.Directory:
        return -EISDIR
      case FileKind.Image: {
        const at = files.position(object)
        const bytes = this.image.bytesOf(kernel.fileWord(file, F.Aux) - 1).subarray(at, at + into.length)
        into.set(bytes)
        files.setPosition(object, at + bytes.length)
        return bytes.length
      }
      case FileKind.Device:
        return readDevice(kernel.fileWord(file, F.Aux), into)
    }
    return -EBADF
  }
  write(p: Task, fd: number, from: Uint8Array): number {
    this.credit -= 1 + from.length / BYTES_PER_CALL
    const file = this.row(p, fd, Access.WRITE)
    return this.letGo(p, file < 0 ? file : this.writeFile(p, file, from))
  }
  private writeFile(p: Task, file: number, from: Uint8Array): number {
    const { kernel, files } = this
    const object = kernel.fileWord(file, F.Object)
    switch (kernel.fileWord(file, F.Kind) as FileKind) {
      case FileKind.Regular: {
        files.waiter = p.slot
        const n = files.writeNext(object, from)
        files.waiter = -1
        return n
      }
      case FileKind.PipeWrite:
        return this.writePipe(p, object, file, from)
      case FileKind.Terminal:
        return this.writePipe(p, kernel.terminalWord(object, T.Output), file, from)
      case FileKind.Device:
        return kernel.fileWord(file, F.Aux) === Device.FULL ? -ENOSPC : from.length
    }
    return -EBADF
  }
  private writePipe(p: Task, pipe: number, file: number, from: Uint8Array): number {
    const { kernel } = this
    const n = kernel.writePipe(p.slot, pipe, (kernel.fileWord(file, F.Flags) & FdFlag.NONBLOCK) !== 0, from)
    this.onOutput?.(pipe)
    if (n !== -EPIPE) return n
    // As on Linux, it is for the thread that wrote.
    kernel.tell(p.slot, kernel.proc(p.slot, P.Thread), Signal.PIPE)
    return this.gone(p) ? GONE : -EPIPE
  }
  seek(p: Task, fd: number, offset: number, whence: number): number {
    const file = this.fileOf(p, fd)
    return file < 0 ? -EBADF : this.letGo(p, this.seekFile(file, offset, whence))
  }
  private seekFile(file: number, offset: number, whence: number): number {
    const { kernel, files } = this
    if (!isStored(kernel.fileWord(file, F.Kind))) return -ESPIPE
    const handle = kernel.fileWord(file, F.Object)
    const base = this.seekBase(handle, whence)
    if (base + offset < 0) return -EINVAL
    if (offset !== 0 || whence !== Whence.CUR) files.setPosition(handle, base + offset)
    return base + offset
  }
  private seekBase(handle: number, whence: number): number {
    if (whence === Whence.SET) return 0
    return whence === Whence.CUR ? this.files.position(handle) : this.files.size(handle)
  }
  private fill(out: Stat): number {
    const { found } = this
    const device = found.type === FileType.CHAR
    out.dev = 1
    out.ino = found.ino
    out.type = found.type
    out.fifo = false
    out.mode = found.mode
    out.nlink = found.nlink
    out.uid = found.uid
    out.gid = found.gid
    out.size = found.size
    out.blocks = Math.ceil(found.size / 512)
    out.rdev = device ? found.aux : 0
    out.atimeMs = found.atime
    out.mtimeMs = found.mtime
    out.ctimeMs = found.ctime
    return 0
  }
  fstat(p: Task, fd: number, out: Stat): number {
    const file = this.fileOf(p, fd)
    return file < 0 ? -EBADF : this.letGo(p, this.statFile(file, out))
  }
  private statFile(file: number, out: Stat): number {
    const { kernel, files } = this
    const kind: FileKind = kernel.fileWord(file, F.Kind)
    const object = kernel.fileWord(file, F.Object)
    if (isStored(kind)) return files.fstat(object, this.found) || this.fill(out)
    const pipe = kind !== FileKind.Terminal
    out.dev = 1
    out.ino = 1 + file
    out.type = pipe ? FT_UNKNOWN : FT_CHAR
    out.fifo = pipe
    out.mode = 0o600
    out.nlink = 1
    out.uid = out.gid = 0
    out.size = pipe ? kernel.held(object) : 0
    out.blocks = 0
    out.rdev = pipe ? 0 : TERMINAL_RDEV + object
    out.atimeMs = out.mtimeMs = out.ctimeMs = 0
    return 0
  }
  fdstat(p: Task, fd: number, out: FdStat): number {
    // libc asks for the rights of the current directory before it opens a relative path.
    if (fd === AT_CWD) {
      out.type = FT_DIR
      out.flags = 0
      out.access = Access.READ | Access.WRITE
      return 0
    }
    const { kernel, files } = this
    const file = this.fileOf(p, fd)
    if (file < 0) return -EBADF
    const kind: FileKind = kernel.fileWord(file, F.Kind)
    const flags = kernel.fileWord(file, F.Flags)
    out.type = kind === FileKind.Terminal ? FT_CHAR : FT_UNKNOWN
    if (isStored(kind)) out.type = files.typeOf(files.inoOf(kernel.fileWord(file, F.Object)))
    out.flags = flags & FILE_FLAGS
    out.access = (flags >> FILE_ACCESS) & (Access.READ | Access.WRITE)
    return this.letGo(p, 0)
  }
  setFlags(p: Task, fd: number, flags: number): number {
    const { kernel } = this
    const file = this.fileOf(p, fd)
    if (file < 0) return -EBADF
    if (isStored(kernel.fileWord(file, F.Kind))) this.files.setAppend(kernel.fileWord(file, F.Object), (flags & FdFlag.APPEND) !== 0)
    kernel.setFileWord(file, F.Flags, (kernel.fileWord(file, F.Flags) & ~FILE_FLAGS) | flags)
    return this.letGo(p, 0)
  }
  truncate(p: Task, fd: number, size: number): number {
    const file = this.row(p, fd, Access.WRITE)
    if (file < 0 || (this.kernel.fileWord(file, F.Kind) as FileKind) !== FileKind.Regular) return this.letGo(p, -EINVAL)
    return this.letGo(p, this.files.truncate(this.kernel.fileWord(file, F.Object), size))
  }
  setTimes(p: Task, fd: number, atimeMs: number | undefined, mtimeMs: number | undefined): number {
    const file = this.fileOf(p, fd)
    if (file < 0 || !isStored(this.kernel.fileWord(file, F.Kind))) return this.letGo(p, -EBADF)
    return this.letGo(p, this.files.utimes(this.kernel.fileWord(file, F.Object), atimeMs ?? NaN, mtimeMs ?? NaN))
  }
  /** Directory entries after `cookie`, until `sink` is full. */
  list(p: Task, fd: number, cookie: number, sink: DirSink): number {
    const file = this.fileOf(p, fd)
    if (file < 0) return -EBADF
    if ((this.kernel.fileWord(file, F.Kind) as FileKind) !== FileKind.Directory) return this.letGo(p, -ENOTDIR)
    return this.letGo(p, this.files.readdir(this.kernel.fileWord(file, F.Object), cookie, sink))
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
    const { kernel } = this
    const file = kernel.file(p.home, fd)
    if (file < 0) return -EBADF
    if ((kernel.fileWord(file, F.Kind) as FileKind) !== FileKind.Terminal) return -ENOTTY
    const terminal = kernel.fileWord(file, F.Object)
    const termios = kernel.termios(terminal)
    switch (request) {
      case Ioctl.TCGETS:
        new Uint8Array(view.buffer, arg, termios.length).set(termios)
        return 0
      case Ioctl.TCSETS:
      case Ioctl.TCSETSW:
      case Ioctl.TCSETSF:
        termios.set(new Uint8Array(view.buffer, arg, termios.length))
        return 0
      case Ioctl.TIOCSCTTY:
        kernel.setProc(p.home, P.Terminal, terminal + 1)
        return 0
      case Ioctl.TIOCGPGRP:
        view.setInt32(arg, kernel.terminalWord(terminal, T.Foreground), true)
        return 0
      case Ioctl.TIOCSPGRP:
        kernel.setTerminalWord(terminal, T.Foreground, view.getInt32(arg, true))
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
    const ready = this.kernel.poll(p.slot, entries, performance.now() >= deadlineMs, p.hears)
    if (ready > 0 || (ready === 0 && !(isMasked && this.deliverable(p)))) return ready
    p.deadline = deadlineMs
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
    const file = this.kernel.file(p.home, fd)
    if (file < 0) return -EBADF
    return isStored(this.kernel.fileWord(file, F.Kind)) ? this.sync(p) : -EINVAL
  }

  // Paths

  stat(p: Task, dirfd: number, path: string, follow: boolean, out: Stat): number {
    const named = openName(path)
    if (named !== NO_NAME && follow) return this.kernel.file(p.home, named) < 0 ? -ENOENT : this.fstat(p, named, out)
    const dir = this.base(p, dirfd, path)
    if (dir < 0) return dir
    return this.files.stat(dir, path, follow, this.found) || this.fill(out)
  }
  access(p: Task, dirfd: number, path: string, mode: number, follow: boolean): number {
    const named = openName(path)
    if (named !== NO_NAME && follow) return this.kernel.file(p.home, named) < 0 ? -ENOENT : 0
    const dir = this.base(p, dirfd, path)
    if (dir < 0) return dir
    const errno = this.files.stat(dir, path, follow, this.found)
    if (errno < 0) return errno
    return mode & 1 && this.found.type !== FileType.DIR && !(this.found.mode & EXEC_BITS) ? -EACCES : 0
  }
  mkdir(p: Task, dirfd: number, path: string, mode: number): number {
    const dir = this.base(p, dirfd, path)
    return dir < 0 ? dir : this.files.mkdir(dir, path, mode & ~this.kernel.proc(p.home, P.Umask))
  }
  rmdir(p: Task, dirfd: number, path: string): number {
    const dir = this.base(p, dirfd, path)
    return dir < 0 ? dir : this.files.rmdir(dir, path)
  }
  unlink(p: Task, dirfd: number, path: string): number {
    const dir = this.base(p, dirfd, path)
    return dir < 0 ? dir : this.files.unlink(dir, path)
  }
  rename(p: Task, fromFd: number, from: string, toFd: number, to: string): number {
    const source = this.base(p, fromFd, from)
    if (source < 0) return source
    const target = this.base(p, toFd, to)
    return target < 0 ? target : this.files.rename(source, from, target, to)
  }
  link(p: Task, fromFd: number, from: string, _follow: boolean, toFd: number, to: string): number {
    const source = this.base(p, fromFd, from)
    if (source < 0) return source
    const target = this.base(p, toFd, to)
    return target < 0 ? target : this.files.link(source, from, target, to)
  }
  symlink(p: Task, target: string, dirfd: number, path: string): number {
    const dir = this.base(p, dirfd, path)
    return dir < 0 ? dir : this.files.symlink(target, dir, path)
  }
  readlink(p: Task, dirfd: number, path: string): string | number {
    const dir = this.base(p, dirfd, path)
    return dir < 0 ? dir : this.files.readlink(dir, path)
  }
  chmod(p: Task, dirfd: number, path: string, _follow: boolean, mode: number): number {
    const dir = this.base(p, dirfd, path)
    return dir < 0 ? dir : this.files.chmod(dir, path, mode & 0o7777)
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
    const parent = this.kernel.proc(p.home, P.Parent)
    return parent < 0 ? 1 : this.kernel.proc(parent, P.Pid)
  }
  private slotOf(p: Task, pid: number): number {
    return pid === 0 || pid === p.pid ? p.home : this.kernel.find(pid)
  }
  getpgid(p: Task, pid: number): number {
    const slot = this.slotOf(p, pid)
    return slot < 0 ? -71 : this.kernel.proc(slot, P.Group)
  }
  setpgid(p: Task, pid: number, pgid: number): number {
    if (pgid < 0) return -EINVAL
    const slot = this.slotOf(p, pid)
    if (slot < 0 || (slot !== p.home && this.kernel.proc(slot, P.Parent) !== p.home)) return -71
    this.kernel.setProc(slot, P.Group, pgid || this.kernel.proc(slot, P.Pid))
    return 0
  }
  /** The tables know no sessions, so this only makes a group and lets go of the terminal. */
  setsid(p: Task): number {
    if (this.kernel.proc(p.home, P.Group) === p.pid) return -EPERM
    this.kernel.setProc(p.home, P.Group, p.pid)
    this.kernel.setProc(p.home, P.Terminal, 0)
    return p.pid
  }
  kill(p: Task, pid: number, signal: number): number {
    if (signal < 0 || signal > MAX_SIGNAL) return -EINVAL
    if (pid === 1) return signal === 0 ? 0 : -EPERM
    const result = this.kernel.kill(pid || p.pid, signal)
    return this.gone(p) ? GONE : result
  }
  killGroup(p: Task, pgid: number, signal: number): number {
    if (signal < 0 || signal > MAX_SIGNAL) return -EINVAL
    const result = this.kernel.killGroup(pgid || this.kernel.proc(p.home, P.Group), signal)
    return this.gone(p) ? GONE : result
  }
  exit(p: Task, code: number): number {
    p.over ??= exited(code)
    return GONE
  }
  waitid(p: Task, idtype: number, id: number, options: number, out: ChildEvent): number {
    if (!(options & (WaitOption.EXITED | WaitOption.STOPPED | WaitOption.CONTINUED))) return -EINVAL
    const which = waitFor(idtype)
    const result = this.kernel.wait(p.slot, which, id, !(options & WaitOption.NOHANG), this.out, (options & WaitOption.NOWAIT) !== 0)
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
  forkReserve(p: Task): number {
    return this.lifecycle.forkReserve(p)
  }
  forkResume(p: Task): number {
    return p.forkResult
  }
  /** One `posix_spawn` file action, in the child. */
  act(p: Task, action: FileAction): number {
    switch (action.kind) {
      case FileActionKind.OPEN:
        return this.openAt(p, action)
      case FileActionKind.CLOSE:
        // As on Linux, one that is not open is no error.
        this.close(p, action.fd)
        return 0
      case FileActionKind.CLOSEFROM:
        for (let fd = action.fd; fd < MAX_FDS; fd++) this.close(p, fd)
        return 0
      case FileActionKind.DUP2:
        if (action.source === action.fd) return this.cloexec(p, action.fd, 0)
        return this.dup(p, action.source, action.fd, true, false)
      case FileActionKind.CHDIR:
        return this.chdir(p, action.path)
      case FileActionKind.FCHDIR: {
        const dir = this.base(p, action.fd, ".")
        return dir < 0 ? dir : this.enter(p.home, dir, ".")
      }
    }
  }
  private openAt(p: Task, { fd, path, oflags, mode }: FileAction & { kind: FileActionKind.OPEN }): number {
    const access = (oflags & LibcOpen.READ ? Access.READ : 0) | (oflags & LibcOpen.WRITE ? Access.WRITE : 0)
    const opened = this.open(p, AT_CWD, path, true, (oflags >> LibcOpen.OFLAGS_SHIFT) & 0xf, access, oflags & FdFlag.APPEND, mode)
    if (opened < 0 || opened === fd) return opened
    const moved = this.dup(p, opened, fd, true, false)
    this.close(p, opened)
    return moved
  }
  getLimit(p: Task, which: number): readonly [number, number] {
    const { kernel } = this
    if (which === RLIMIT_NOFILE) return [kernel.proc(p.home, P.FileLimit) || MAX_FDS, kernel.proc(p.home, P.FileLimitHard) || MAX_FDS]
    if (which === RLIMIT_NPROC) return [MAX_PROCS, MAX_PROCS]
    return p.limits.get(which) ?? UNLIMITED
  }
  setLimit(p: Task, which: number, soft: number, hard: number): number {
    if (soft > hard) return -EINVAL
    if (hard > this.getLimit(p, which)[1]) return -EPERM
    if (which !== RLIMIT_NOFILE) {
      p.limits.set(which, [soft, hard])
      return 0
    }
    this.kernel.setProc(p.home, P.FileLimit, soft)
    this.kernel.setProc(p.home, P.FileLimitHard, hard)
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
        const result = real ? kernel.dispose(p.home, toTables(signal), mode & SignalMode.MASK as number, (mode & SPACE_CHILD_WAIT) !== 0) : 0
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
   * gate around this call runs the handlers that are due. It answers 0, because no call here is cut short by a signal
   * that is deferred, so there is nothing to restart.
   */
  private signalZero(p: Task, mode: number): number {
    const { kernel } = this
    p.borrowed = mode === ENTER_VFORK
    switch ((p.borrowed ? SignalMode.CRITICAL_ENTER : mode) as SignalMode) {
      case SignalMode.CRITICAL_ENTER:
        kernel.critical(p.slot, 1)
        return 0
      case SignalMode.CRITICAL_EXIT:
      case SignalMode.CRITICAL_EXIT_DISPATCH:
        kernel.critical(p.slot, -1)
        return this.gone(p) ? GONE : 0
      case SignalMode.DEFAULT:
        return fromTables(kernel.claimSignal(p.slot))
      case SignalMode.CHECK_FATAL:
        return this.gone(p) ? GONE : 0
    }
    return -EINVAL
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
  endSuspend(p: Task): number {
    this.kernel.endSuspend(p.slot)
    return this.gone(p) ? GONE : -EINTR
  }
  claim(p: Task, out: SignalInfo): number {
    const signal = this.kernel.claimSignal(p.slot)
    out.code = out.pid = out.status = 0
    if (signal !== 0 && this.kernel.isFromThread) {
      out.code = FROM_THREAD
      out.pid = p.pid
    }
    if (signal !== (Sig.CHLD as number)) return fromTables(signal)
    const status = this.kernel.proc(p.home, P.ChildStatus)
    out.pid = this.kernel.proc(p.home, P.ChildPid)
    out.code = codeOf(status)
    out.status = valueOf(status)
    return signal
  }
}

const NO_NAME = -1
const STDIO: Readonly<Record<string, number>> = { stdin: 0, stdout: 1, stderr: 2 }
/** The descriptor that a name such as `/dev/fd/3` or `/dev/stdin` stands for, or `NO_NAME`. */
function openName(path: string): number {
  if (!path.startsWith("/dev/") && !path.startsWith("/proc/self/fd/")) return NO_NAME
  const [, number, name] = /^(?:\/(?:dev|proc\/self)\/fd\/(\d{1,4})|\/dev\/(std(?:in|out|err)))$/.exec(path) ?? []
  if (number !== undefined) return Number(number)
  return name === undefined ? NO_NAME : STDIO[name]!
}

/** The low 7 bits of a status word are the signal that ended the process. */
const signalOf = (status: number): number => status & 0x7f
const codeOf = (status: number): number => (signalOf(status) ? ChildCode.KILLED : ChildCode.EXITED)
const valueOf = (status: number): number => signalOf(status) || (status >> 8) & 0xff

function readDevice(rdev: number, into: Uint8Array): number {
  if (rdev === Device.NULL) return 0
  if (rdev !== Device.RANDOM && rdev !== Device.URANDOM) {
    into.fill(0)
    return into.length
  }
  for (let at = 0; at < into.length; at += RANDOM_CHUNK) {
    const chunk = new Uint8Array(Math.min(RANDOM_CHUNK, into.length - at))
    into.set(crypto.getRandomValues(chunk), at)
  }
  return into.length
}
export { EAGAIN }
