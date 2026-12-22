// The shared guest imports over the shared-memory kernel. A process is a row in its tables; what the
// calls get is the image that runs it here.
import {
  BLOCK, type Calls, type ChildEvent, type DirEntry, type ExecRequest, type FdStat, GONE, type PollEntry, type SignalInfo, type Stat, type StringBlock,
} from "../../abi/calls.ts"
import { ChildCode, FT_CHAR, FT_DIR, FT_FILE, FT_UNKNOWN, Open, SignalMode, WaitOption } from "../../abi/wire.ts"
import { Disposition, type Kernel, type PollRequest } from "../kernel/kernel.ts"
import { Access, Errno, exited, F, FD_CLOEXEC, FD_PREOPEN, FILE_ACCESS, FILE_FLAGS, FileKind, MAX_FDS, NONE, P, Signal, signaled, WOULD_BLOCK } from "../kernel/layout.ts"
import type { Tree } from "./files.ts"
import type { Image } from "./image.ts"

/** What the calls need from the Worker that runs the programs. */
export interface Host {
  readonly kernel: Kernel
  readonly tree: Tree
  /** True once the current program must not run on. */
  over: boolean
  checkpoint(): void
  exec(request: ExecRequest, module: number): void
  /** A child's exit status reached its parent. */
  collected(): void
  forkReserve(): number
}
/** How libc names the current directory as a descriptor. */
const CWD_FD = -2
/** Read and write interest in each descriptor. A longer list would let a guest decide how long the lock is held. */
const MAX_POLL = 2 * MAX_FDS
const ROOT = "/"
const NO_CHILD_WAIT = 0x200
const TYPES: Partial<Record<FileKind, number>> = {
  [FileKind.Null]: FT_CHAR,
  [FileKind.Terminal]: FT_CHAR,
  [FileKind.Directory]: FT_DIR,
  [FileKind.Regular]: FT_FILE,
}
const READ_ONLY = -Errno.ROFS
const UNLIMITED = [Infinity, Infinity] as const
const RLIMIT_NOFILE = 7
/** The guest's set has signal 1 in bit 0. The tables keep each signal in the bit of its number. */
const toMask = (set: bigint) => Number(set & 0x7fff_ffffn) << 1
const fromMask = (mask: number) => BigInt(mask >>> 1)
const isPipe = (kind: FileKind) => kind === FileKind.PipeRead || kind === FileKind.PipeWrite

export class PoolCalls implements Calls<Image> {
  /** When the wait that was just asked for ends by itself. */
  deadline = Infinity
  private readonly pair = new Int32Array(2)

  constructor(private readonly host: Host) {}

  private get kernel(): Kernel {
    return this.host.kernel
  }

  // Life

  private leave(p: Image, status: number): number {
    if (!this.host.over) this.kernel.end(p.slot, status)
    this.host.over = true
    return GONE
  }
  gone(p: Image): boolean {
    if (this.host.over) return true
    const signal = this.kernel.proc(p.slot, P.Kill)
    if (signal === 0) return false
    this.leave(p, signaled(signal))
    return true
  }
  /** The result of a call that may have ended its own process. */
  private unlessGone(p: Image, result: number): number {
    return this.gone(p) ? GONE : result
  }
  deliverable(p: Image): boolean {
    return this.kernel.deliverable(p.slot)
  }
  tick(p: Image): number {
    this.host.checkpoint()
    return this.unlessGone(p, 0)
  }
  argv(p: Image): StringBlock {
    return p.args
  }
  environ(p: Image): StringBlock {
    return p.env
  }
  exit(p: Image, code: number): number {
    return this.leave(p, exited(code))
  }

  // Descriptors

  private kind(file: number): FileKind {
    return this.kernel.fileWord(file, F.Kind)
  }
  private allows(file: number, access: Access): boolean {
    return ((this.kernel.fileWord(file, F.Flags) >> FILE_ACCESS) & access) !== 0
  }
  read(p: Image, fd: number, into: Uint8Array): number {
    const { kernel } = this
    const file = kernel.file(p.slot, fd)
    if (file < 0 || !this.allows(file, Access.Read)) return -Errno.BADF
    const kind = this.kind(file)
    if (kind === FileKind.PipeRead) return kernel.readPipe(p.slot, file, into, 0, into.length)
    if (kind === FileKind.Directory) return -Errno.ISDIR
    if (kind !== FileKind.Regular) return 0
    const { data } = this.host.tree.nodes[kernel.fileWord(file, F.Object)]!
    const offset = kernel.fileWord(file, F.Offset)
    const count = Math.min(into.length, data.length - offset)
    if (count <= 0) return 0
    into.set(data.subarray(offset, offset + count))
    kernel.setFileWord(file, F.Offset, offset + count)
    return count
  }
  write(p: Image, fd: number, from: Uint8Array): number {
    const { kernel } = this
    const file = kernel.file(p.slot, fd)
    if (file < 0 || !this.allows(file, Access.Write)) return -Errno.BADF
    if (this.kind(file) !== FileKind.PipeWrite) return from.length
    const count = kernel.writePipe(p.slot, file, from, 0, from.length)
    if (count !== -Errno.PIPE) return count
    kernel.kill(kernel.proc(p.slot, P.Pid), Signal.PIPE)
    return this.unlessGone(p, count)
  }
  close(p: Image, fd: number): number {
    return this.kernel.close(p.slot, fd)
  }
  seek(p: Image, fd: number, offset: number, whence: number): number {
    const { kernel } = this
    const file = kernel.file(p.slot, fd)
    if (file < 0) return -Errno.BADF
    if (isPipe(this.kind(file))) return -Errno.SPIPE
    const size = this.host.tree.nodes[kernel.fileWord(file, F.Object)]!.data.length
    const next = [0, kernel.fileWord(file, F.Offset), size][whence]! + offset
    if (next < 0) return -Errno.INVAL
    kernel.setFileWord(file, F.Offset, next)
    return next
  }
  private fill(out: Stat, node: number, kind: FileKind): number {
    out.dev = 1
    out.ino = node + 1
    out.type = TYPES[kind] ?? FT_UNKNOWN
    out.fifo = isPipe(kind)
    out.mode = isPipe(kind) ? 0o600 : 0o755
    out.nlink = 1
    out.size = isPipe(kind) ? 0 : (this.host.tree.nodes[node]?.data.length ?? 0)
    out.rdev = kind === FileKind.Null ? 0x103 : 0
    return 0
  }
  fstat(p: Image, fd: number, out: Stat): number {
    const file = this.kernel.file(p.slot, fd)
    if (file < 0) return -Errno.BADF
    return this.fill(out, this.kernel.fileWord(file, F.Object), this.kind(file))
  }
  fdstat(p: Image, fd: number, out: FdStat): number {
    const file = this.kernel.file(p.slot, fd)
    if (file < 0 && fd !== CWD_FD) return -Errno.BADF
    const flags = fd === CWD_FD ? 0 : this.kernel.fileWord(file, F.Flags)
    out.type = fd === CWD_FD ? FT_DIR : (TYPES[this.kind(file)] ?? FT_UNKNOWN)
    out.flags = flags & FILE_FLAGS
    out.access = fd === CWD_FD ? Access.Read | Access.Write : flags >> FILE_ACCESS
    return 0
  }
  setFlags(p: Image, fd: number, flags: number): number {
    const file = this.kernel.file(p.slot, fd)
    if (file < 0) return -Errno.BADF
    this.kernel.setFileWord(file, F.Flags, (this.kernel.fileWord(file, F.Flags) & ~FILE_FLAGS) | flags)
    return 0
  }
  readdir(p: Image, fd: number, cookie: number, out: DirEntry): number {
    const file = this.kernel.file(p.slot, fd)
    if (file < 0) return -Errno.BADF
    if (this.kind(file) !== FileKind.Directory) return -Errno.NOTDIR
    const node = this.host.tree.children(this.kernel.fileWord(file, F.Object))[cookie]
    if (node === undefined) return 0
    const { path, kind } = this.host.tree.nodes[node]!
    out.name = path.slice(path.lastIndexOf("/") + 1)
    out.ino = node + 1
    out.type = TYPES[kind] ?? FT_UNKNOWN
    out.next = cookie + 1
    return 1
  }
  preopen(p: Image, fd: number): string | undefined {
    return this.kernel.fdWord(p.slot, fd) & FD_PREOPEN ? ROOT : undefined
  }
  dup(p: Image, fd: number, target: number, exact: boolean, cloexec: boolean): number {
    if (target < 0 || target >= MAX_FDS) return exact ? -Errno.BADF : -Errno.INVAL
    return this.kernel.dup(p.slot, fd, target, exact, cloexec)
  }
  cloexec(p: Image, fd: number, mode: number): number {
    const word = this.kernel.fdWord(p.slot, fd)
    if (!word) return -Errno.BADF
    if (mode === 2) return word & FD_CLOEXEC ? 1 : 0
    return this.kernel.setCloexec(p.slot, fd, mode === 1)
  }
  pipe(p: Image, flags: number): number {
    const made = this.kernel.pipe(p.slot, (flags & 1) !== 0)
    return typeof made === "number" ? made : made[0] | (made[1] << 16)
  }
  ioctl(): number {
    return -Errno.NOTTY
  }
  poll(p: Image, entries: readonly PollEntry[], deadlineMs: number): number {
    if (entries.length > MAX_POLL) return -Errno.INVAL
    const result = this.kernel.poll(p.slot, entries as readonly PollRequest[], performance.now() >= deadlineMs)
    if (result === WOULD_BLOCK) this.deadline = deadlineMs
    return result
  }

  // Paths. The tree is read-only, because file state is another lab's subject.

  private find(path: string): number {
    return this.host.tree.find(path.startsWith(ROOT) ? path : `${ROOT}${path}`)
  }
  open(p: Image, _dirfd: number, path: string, _follow: boolean, oflags: number, access: number, fdflags: number): number {
    const node = this.find(path)
    if (node < 0) return oflags & Open.CREAT ? READ_ONLY : -Errno.NOENT
    const { kind } = this.host.tree.nodes[node]!
    if (oflags & Open.DIRECTORY && kind !== FileKind.Directory) return -Errno.NOTDIR
    if (access & Access.Write && kind === FileKind.Regular) return READ_ONLY
    return this.kernel.open(p.slot, kind, node, oflags & Open.CLOEXEC ? FD_CLOEXEC : 0, access, fdflags)
  }
  stat(_p: Image, _dirfd: number, path: string, _follow: boolean, out: Stat): number {
    const node = this.find(path)
    return node < 0 ? -Errno.NOENT : this.fill(out, node, this.host.tree.nodes[node]!.kind)
  }
  access(_p: Image, _dirfd: number, path: string): number {
    return this.find(path) < 0 ? -Errno.NOENT : 0
  }
  chdir(_p: Image, path: string): number {
    return this.find(path) < 0 ? -Errno.NOENT : 0
  }
  getcwd(): string {
    return ROOT
  }
  umask(p: Image, mask: number): number {
    const old = this.kernel.proc(p.slot, P.Umask)
    this.kernel.setProc(p.slot, P.Umask, mask)
    return old
  }
  readlink(_p: Image, _dirfd: number, path: string): number {
    return this.find(path) < 0 ? -Errno.NOENT : -Errno.INVAL
  }
  truncate = () => READ_ONLY
  setTimes = () => READ_ONLY
  mkdir = () => READ_ONLY
  rmdir = () => READ_ONLY
  unlink = () => READ_ONLY
  rename = () => READ_ONLY
  link = () => READ_ONLY
  symlink = () => READ_ONLY
  chmod = () => READ_ONLY

  // Processes

  pid(p: Image): number {
    return this.kernel.proc(p.slot, P.Pid)
  }
  ppid(p: Image): number {
    const parent = this.kernel.proc(p.slot, P.Parent)
    return parent === NONE ? 1 : this.kernel.proc(parent, P.Pid)
  }
  getpgid(p: Image, pid: number): number {
    const slot = pid === 0 ? p.slot : this.kernel.find(pid)
    return slot === NONE ? -Errno.SRCH : this.kernel.proc(slot, P.Group)
  }
  setpgid(p: Image, pid: number, group: number): number {
    const slot = pid === 0 ? p.slot : this.kernel.find(pid)
    if (slot === NONE) return -Errno.SRCH
    this.kernel.setProc(slot, P.Group, group || this.kernel.proc(slot, P.Pid))
    return 0
  }
  kill(p: Image, pid: number, signal: number): number {
    return this.unlessGone(p, this.kernel.kill(pid || this.pid(p), signal))
  }
  killGroup(p: Image, group: number, signal: number): number {
    return this.unlessGone(p, this.kernel.killGroup(group || this.getpgid(p, 0), signal))
  }
  waitid(p: Image, idtype: number, id: number, options: number, out: ChildEvent): number {
    const hang = (options & WaitOption.NOHANG) === 0
    const result = this.kernel.wait(p.slot, idtype, id, hang, this.pair, (options & WaitOption.NOWAIT) !== 0)
    if (result !== 0) return result
    this.event(out, this.pair[0]!, this.pair[1]!)
    if (out.pid > 0) this.host.collected()
    return 0
  }
  private event(out: ChildEvent, pid: number, status: number): void {
    const signal = status & 127
    out.pid = pid
    out.code = pid === 0 ? 0 : signal ? ChildCode.KILLED : ChildCode.EXITED
    out.status = signal || status >> 8
  }
  sleep(p: Image, deadlineMs: number): number {
    if (performance.now() >= deadlineMs) return 0
    this.deadline = deadlineMs
    return this.kernel.blockUntil(p.slot)
  }
  exec(_p: Image, request: ExecRequest): number {
    const node = this.find(request.executable)
    if (node < 0) return -Errno.NOENT
    const { kind, module } = this.host.tree.nodes[node]!
    if (kind !== FileKind.Regular) return -Errno.ACCES
    if (module < 0) return -Errno.NOEXEC
    this.host.exec(request, module)
    this.host.over = true
    return GONE
  }
  forkReserve(): number {
    return this.host.forkReserve()
  }
  forkResume(p: Image): number {
    return p.forkResult
  }
  getLimit(_p: Image, which: number): readonly [number, number] {
    return which === RLIMIT_NOFILE ? [MAX_FDS, MAX_FDS] : UNLIMITED
  }
  setLimit(): number {
    return 0
  }

  // Signals

  signal(p: Image, signal: number, mode: number): number {
    const { kernel } = this
    const how = mode & SignalMode.MASK
    if (how <= SignalMode.HANDLE)
      return this.unlessGone(p, kernel.dispose(p.slot, signal, how as unknown as Disposition, (mode & NO_CHILD_WAIT) !== 0))
    switch (how) {
      case SignalMode.RAISE:
        return this.kill(p, 0, signal)
      case SignalMode.QUERY:
        return kernel.disposition(p.slot, signal)
      case SignalMode.CRITICAL_ENTER:
        kernel.critical(p.slot, 1)
        return 0
      case SignalMode.CRITICAL_EXIT:
      case SignalMode.CRITICAL_EXIT_DISPATCH:
        kernel.critical(p.slot, -1)
        return this.unlessGone(p, 0)
      case SignalMode.ABORT:
        return this.leave(p, signaled(signal))
      case SignalMode.CHECK_FATAL:
        return this.unlessGone(p, 0)
    }
    return -Errno.INVAL
  }
  signalMask(p: Image): bigint {
    return fromMask(this.kernel.proc(p.slot, P.Blocked))
  }
  setSignalMask(p: Image, how: number, set: bigint): number {
    if (how > 2) return -Errno.INVAL
    this.kernel.changeMask(p.slot, how, toMask(set))
    return this.unlessGone(p, 0)
  }
  suspendSignals(p: Image, set: bigint | undefined): number {
    return this.unlessGone(p, this.kernel.suspend(p.slot, set === undefined ? undefined : toMask(set)))
  }
  endSuspend(p: Image): number {
    this.kernel.endSuspend(p.slot)
    return this.unlessGone(p, -Errno.INTR)
  }
  claim(p: Image, out: SignalInfo): number {
    const signal = this.kernel.claimSignal(p.slot)
    out.code = out.pid = out.status = 0
    if (signal === Signal.CHLD) this.event(out, this.kernel.proc(p.slot, P.ChildPid), this.kernel.proc(p.slot, P.ChildStatus))
    return signal
  }
}
if (WOULD_BLOCK !== BLOCK) throw new Error("the kernel and the imports disagree on the word for waiting")
