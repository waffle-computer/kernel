/**
 * The calls that today's Bun imports from `runtime_proc`, made of the kernel's own. They run in Bun's Worker, on its side
 * of the lane. A Bun that calls Waffle's libc for its processes would need nothing of this.
 */
import { EACCES, EAGAIN, EBADF, ECHILD, EINVAL, ENOSYS, FT_CHAR, FT_DIR, FT_FILE, type Guest, SignalMode, WaitId, WaitOption } from "../../../abi/wire.ts"
import type { LaneCalls } from "../caller.ts"

type Call = (...args: number[]) => number
type Calls = Readonly<Record<string, Call>>
const WASI = "wasi_snapshot_preview1"
const PROC = "runtime_proc"
const FS = "runtime_fs"

const AT_CWD = -2
const FOLLOW = 1
const EXECUTABLE = 1
const NONBLOCK = 4
const FIRST_OWN_FD = 3
const TCGETS = 0x5401
const TERMIOS_BYTES = 60
const FDSTAT_BYTES = 24
const FILESTAT_BYTES = 64
const FILESTAT_TYPE = 16
const WAIT_BYTES = 32
const SIGNAL_BYTES = 24
const MASK_BYTES = 8
const SIGCHLD = 17
const EXITED = 1
const NOT_FOUND = -1
const PROBE_FILE = 1
/** What a signal dispatcher answers when handlers ran, and the call it interrupted is not to be repeated. */
const RAN = 1

/** What `fd_kind` answers. */
enum FdKind {
  Other = 0,
  Pipe = 1,
  Terminal = 2,
  File = 3,
  Directory = 4,
}
/** What `runtime_proc.poll` can wait for. */
enum Watch {
  FdRead = 0,
  FdWrite = 1,
  ChildExit = 2,
  JobEmpty = 4,
  ChildStart = 6,
}
const WATCH_BYTES = 16
const READABLE = 1
const WRITABLE = 2
/** `poll_oneoff`. */
enum Tag {
  Clock = 0,
  FdRead = 1,
  FdWrite = 2,
}
const SUBSCRIPTION_BYTES = 48
const EVENT_BYTES = 32
const MONOTONIC = 1

interface Watched {
  readonly kind: Watch
  readonly id: number
}
interface OldSpawn {
  readonly executable: string
  readonly argv: readonly string[]
  readonly env: Readonly<Record<string, string>>
  readonly cwd: string
  readonly fds: readonly { readonly child: number; readonly parent: number }[]
}

export class OldCalls {
  private readonly children = new Set<number>()
  /** Pipe ends that this program made, which it reads and writes without waiting. */
  private readonly quick = new Set<number>()
  private readonly signals: number[] = []
  private readonly requests = new Map<number, number>()
  private nextRequest = 1
  private childNews = 0
  private hearsChildren = false
  private readonly encoder = new TextEncoder()
  private readonly decoder = new TextDecoder()

  constructor(private readonly guest: Guest, private readonly lane: LaneCalls) {}

  readonly proc: Calls = {
    pipe: (out) => this.pipe(out >>> 0),
    fd_kind: (fd) => this.kindOf(fd),
    read: (fd, ptr, length) => this.move(fd, ptr >>> 0, length >>> 0, false),
    write: (fd, ptr, length) => this.move(fd, ptr >>> 0, length >>> 0, true),
    spawn: (ptr, length) => this.spawn(ptr >>> 0, length >>> 0),
    spawn_error: () => 0,
    start_status: (pid) => (this.children.has(pid) ? 0 : -ECHILD),
    wait: (pid, out) => this.wait(WaitId.PID, pid, out >>> 0),
    wait_job: (job, _flags, out) => this.wait(WaitId.PGID, job, out >>> 0),
    job_of: (pid) => this.lane.call(`${PROC}.getpgid`, pid),
    kill_job: (job, signal) => this.lane.call(`${PROC}.kill_group`, job, signal),
    poll: (ptr, count, timeout, out) => this.poll(ptr >>> 0, count, timeout, out >>> 0),
    signal: (signal, mode) => this.signal(signal, mode),
    access_start: (ptr, length, cwd, cwdLength) => this.look(this.text(ptr, length), this.text(cwd, cwdLength)),
    access_take: (request) => this.take(request),
    access_cancel: (request) => (this.requests.delete(request), 0),
  }
  readonly fs: Calls = {
    path_probe: (dir, ptr, length, kind, found) => this.probe(dir, ptr >>> 0, length >>> 0, kind, found >>> 0),
    path_realpath: (dir, ptr, length, out, capacity, used) => this.realpath(dir, this.text(ptr, length), out >>> 0, capacity >>> 0, used >>> 0),
    watch_open: () => ENOSYS,
    watch_read: () => ENOSYS,
    watch_next: () => ENOSYS,
    watch_close: () => EBADF,
    watch_ready: () => 0,
  }
  /** Kernel-side signals that Bun has handlers for wait here until its event loop asks. */
  readonly dispatch = (): number => {
    const signal = this.claim()
    if (signal <= 0) return 0
    if (signal === SIGCHLD) this.childNews++
    else this.signals.push(signal)
    return RAN
  }
  private claim(): number {
    this.lane.begin()
    return this.lane.call(`${PROC}.claim_signal`, this.lane.room(SIGNAL_BYTES))
  }

  private text(ptr: number, length: number): string {
    return this.decoder.decode(this.guest.bytes.slice(ptr >>> 0, (ptr >>> 0) + length))
  }
  /** Puts text into the window and answers where it is. */
  private put(bytes: Uint8Array): number {
    const at = this.lane.room(bytes.length)
    this.lane.window.set(bytes, at)
    return at
  }

  // Descriptors

  private pipe(out: number): number {
    const { lane, guest } = this
    lane.begin()
    const at = lane.room(8)
    const result = lane.call(`${PROC}.pipe2`, at, 0)
    if (result < 0) return result
    for (let i = 0; i < 2; i++) {
      const fd = lane.view.getUint32(at + i * 4, true)
      this.quick.delete(fd)
      guest.view.setUint32(out + i * 4, fd, true)
    }
    return 0
  }
  private kindOf(fd: number): number {
    const { lane } = this
    lane.begin()
    const at = lane.room(FDSTAT_BYTES)
    const errno = lane.call(`${WASI}.fd_fdstat_get`, fd, at)
    if (errno !== 0) return -errno
    const type = lane.window[at]
    if (type === FT_FILE) return FdKind.File
    if (type === FT_DIR) return FdKind.Directory
    if (type !== FT_CHAR) return FdKind.Pipe
    return lane.call(`${PROC}.tty_ioctl`, fd, TCGETS, lane.room(TERMIOS_BYTES)) === 0 ? FdKind.Terminal : FdKind.Other
  }
  /** Reads or writes once, and never waits. Standard streams are shared with others, so their flags stay as they are. */
  private move(fd: number, ptr: number, length: number, writes: boolean): number {
    const { lane, guest } = this
    if (fd >= FIRST_OWN_FD && !this.quick.has(fd)) {
      const errno = lane.call(`${WASI}.fd_fdstat_set_flags`, fd, NONBLOCK)
      if (errno !== 0) return -errno
      this.quick.add(fd)
    }
    if (fd < FIRST_OWN_FD && !this.isReady(fd, writes)) return -EAGAIN
    lane.begin()
    const moved = lane.room(8)
    const iov = lane.room(8)
    const bytes = Math.min(length, lane.left)
    const at = lane.room(bytes)
    lane.view.setUint32(iov, at, true)
    lane.view.setUint32(iov + 4, bytes, true)
    if (writes) lane.window.set(guest.bytes.subarray(ptr, ptr + bytes), at)
    const errno = lane.call(`${WASI}.${writes ? "fd_write" : "fd_read"}`, fd, iov, 1, moved)
    if (errno !== 0) return -errno
    const count = lane.view.getUint32(moved, true)
    if (!writes) guest.bytes.set(lane.window.subarray(at, at + count), ptr)
    return count
  }
  private isReady(fd: number, writes: boolean): boolean {
    return this.wakeOn([{ kind: writes ? Watch.FdWrite : Watch.FdRead, id: fd }], 0).length > 0
  }

  // Children

  private spawn(ptr: number, length: number): number {
    const { lane } = this
    if (!this.hearsChildren) lane.call(`${PROC}.signal`, SIGCHLD, SignalMode.HANDLE)
    this.hearsChildren = true
    let old: OldSpawn
    try {
      old = JSON.parse(this.text(ptr, length)) as OldSpawn
    } catch {
      return -EINVAL
    }
    const request = { executable: old.executable, argv: old.argv, env: old.env, fileActions: actionsOf(old) }
    lane.begin()
    const bytes = this.encoder.encode(JSON.stringify(request))
    const at = this.put(bytes)
    const pid = lane.call(`${PROC}.spawn`, at, bytes.length)
    if (pid > 0) this.children.add(pid)
    return pid
  }
  /** Looks for a child that has ended. With `keeps` it can be collected later. */
  private ended(by: WaitId, id: number, keeps: boolean): { readonly result: number; readonly at: number } {
    const { lane } = this
    lane.begin()
    const at = lane.room(WAIT_BYTES)
    const result = lane.call(`${PROC}.waitid`, by, id, WaitOption.EXITED | WaitOption.NOHANG | (keeps ? WaitOption.NOWAIT : 0), at)
    if (result < 0) return { result, at }
    return { result: lane.view.getInt32(at, true), at }
  }
  private wait(by: WaitId, id: number, out: number): number {
    const { result: pid, at } = this.ended(by, id, false)
    if (pid < 0) return pid
    if (pid === 0) return -EAGAIN
    const { view } = this.lane
    this.guest.view.setUint32(out, view.getInt32(at + 4, true) === EXITED ? 0 : 1, true)
    this.guest.view.setInt32(out + 4, view.getInt32(at + 8, true), true)
    this.children.delete(pid)
    return 0
  }

  // Waiting

  private poll(ptr: number, count: number, timeout: number, out: number): number {
    const { view } = this.guest
    const watched = Array.from({ length: count }, (_, i): Watched => ({ kind: view.getUint32(ptr + i * WATCH_BYTES, true), id: view.getInt32(ptr + i * WATCH_BYTES + 4, true) }))
    const deadline = timeout < 0 ? Infinity : performance.now() + timeout
    for (;;) {
      const news = this.childNews
      const ready = watched.filter((each) => this.isOver(each))
      const last = ready.length > 0 || performance.now() >= deadline
      const all = ready.concat(this.childNews === news ? this.wakeOn(watched.filter(isFd), last ? 0 : deadline - performance.now()) : [])
      if (all.length > 0 || last || this.signals.length > 0) return this.answer(ptr, watched, all, out)
    }
  }
  private isOver({ kind, id }: Watched): boolean {
    if (kind === Watch.ChildStart) return true
    if (kind !== Watch.ChildExit && kind !== Watch.JobEmpty) return false
    return this.ended(kind === Watch.ChildExit ? WaitId.PID : WaitId.PGID, id, true).result !== 0
  }
  private answer(ptr: number, watched: readonly Watched[], ready: readonly Watched[], out: number): number {
    const { view } = this.guest
    let at = out
    for (const [i, each] of watched.entries()) {
      if (!ready.includes(each)) continue
      view.setBigUint64(at, view.getBigUint64(ptr + i * WATCH_BYTES + 8, true), true)
      view.setUint32(at + 8, each.kind, true)
      view.setUint32(at + 12, each.kind === Watch.FdWrite ? WRITABLE : READABLE, true)
      at += WATCH_BYTES
    }
    return (at - out) / WATCH_BYTES
  }
  /** The descriptors that are ready, after a wait of at most `ms`, which a signal ends. */
  private wakeOn(watched: readonly Watched[], ms: number): readonly Watched[] {
    const { lane } = this
    lane.begin()
    const { view } = lane
    const count = watched.length + (ms === Infinity ? 0 : 1)
    if (count === 0) return this.sleep()
    const input = lane.room(count * SUBSCRIPTION_BYTES)
    const output = lane.room(count * EVENT_BYTES)
    const found = lane.room(8)
    lane.window.fill(0, input, input + count * SUBSCRIPTION_BYTES)
    for (const [i, { kind, id }] of watched.entries()) {
      const at = input + i * SUBSCRIPTION_BYTES
      view.setBigUint64(at, BigInt(i), true)
      view.setUint8(at + 8, kind === Watch.FdWrite ? Tag.FdWrite : Tag.FdRead)
      view.setUint32(at + 16, id, true)
    }
    if (ms !== Infinity) {
      const at = input + watched.length * SUBSCRIPTION_BYTES
      view.setBigUint64(at, BigInt(watched.length), true)
      view.setUint8(at + 8, Tag.Clock)
      view.setUint32(at + 16, MONOTONIC, true)
      view.setBigUint64(at + 24, BigInt(Math.max(0, Math.round(ms * 1e6))), true)
    }
    if (lane.call(`${WASI}.poll_oneoff`, input, output, count, found) !== 0) return []
    return Array.from({ length: view.getUint32(found, true) }, (_, i) => watched[Number(view.getBigUint64(output + i * EVENT_BYTES, true))]).filter((each) => each !== undefined)
  }
  /** Until a signal comes. */
  private sleep(): readonly Watched[] {
    const at = this.lane.room(MASK_BYTES)
    this.lane.window.fill(0, at, at + MASK_BYTES)
    this.lane.call(`${PROC}.sigsuspend`, at, MASK_BYTES)
    return []
  }
  private signal(signal: number, mode: number): number {
    if (signal !== 0) return this.lane.call(`${PROC}.signal`, signal, mode)
    if (mode !== 0) return this.lane.call(`${PROC}.__waffle_fatal`)
    return this.signals.shift() ?? 0
  }

  // Files

  private statOf(dir: number, path: Uint8Array): { readonly errno: number; readonly type: number } {
    const { lane } = this
    lane.begin()
    const at = this.put(path)
    const out = lane.room(FILESTAT_BYTES)
    const errno = lane.call(`${WASI}.path_filestat_get`, dir, FOLLOW, at, path.length, out)
    return { errno, type: errno === 0 ? lane.window[out + FILESTAT_TYPE]! : NOT_FOUND }
  }
  private look(path: string, cwd: string): number {
    const full = this.encoder.encode(path.startsWith("/") ? path : `${cwd}/${path}`)
    this.requests.set(this.nextRequest, this.canRun(full))
    return this.nextRequest++
  }
  private canRun(path: Uint8Array): number {
    const { errno, type } = this.statOf(AT_CWD, path)
    if (errno !== 0) return -errno
    if (type !== FT_FILE) return -EACCES
    this.lane.begin()
    const at = this.put(path)
    return 0 - this.lane.call(`${FS}.path_access`, AT_CWD, at, path.length, EXECUTABLE, FOLLOW)
  }
  private take(request: number): number {
    const result = this.requests.get(request) ?? -EINVAL
    this.requests.delete(request)
    return result
  }
  private probe(dir: number, ptr: number, length: number, kind: number, found: number): number {
    const { bytes, view } = this.guest
    const wanted = kind === PROBE_FILE ? FT_FILE : FT_DIR
    let index = 0
    for (let from = ptr, end = ptr + length; from < end; index++) {
      const zero = bytes.indexOf(0, from)
      if (zero < 0 || zero >= end) return EINVAL
      if (this.statOf(dir, bytes.slice(from, zero)).type === wanted) {
        view.setUint32(found, index, true)
        return 0
      }
      from = zero + 1
    }
    view.setInt32(found, NOT_FOUND, true)
    return 0
  }
  /** One question for each part of the path, as libc does it. */
  private realpath(dir: number, path: string, out: number, capacity: number, used: number): number {
    const { errno } = this.statOf(dir, this.encoder.encode(path))
    if (errno !== 0) return errno
    const real = this.encoder.encode(this.resolve(dir, path))
    this.guest.view.setUint32(used, real.length, true)
    if (real.length > capacity) return ENOBUFS
    this.guest.bytes.set(real, out)
    return 0
  }
  private resolve(dir: number, path: string): string {
    const left = path.split("/").reverse()
    const done: string[] = []
    while (left.length > 0) {
      const part = left.pop()!
      if (part === "" || part === ".") continue
      if (part === "..") {
        done.pop()
        continue
      }
      const link = this.linkAt(dir, `/${done.concat(part).join("/")}`)
      if (link === undefined) {
        done.push(part)
        continue
      }
      if (link.startsWith("/")) done.length = 0
      left.push(...link.split("/").reverse())
    }
    return `/${done.join("/")}`
  }
  private linkAt(dir: number, path: string): string | undefined {
    const { lane } = this
    lane.begin()
    const bytes = this.encoder.encode(path)
    const at = this.put(bytes)
    const target = lane.room(PATH_BYTES)
    const used = lane.room(8)
    if (lane.call(`${WASI}.path_readlink`, dir, at, bytes.length, target, PATH_BYTES, used) !== 0) return undefined
    return this.decoder.decode(lane.window.slice(target, target + lane.view.getUint32(used, true)))
  }
}
const ENOBUFS = 42
const PATH_BYTES = 4096
const isFd = ({ kind }: Watched): boolean => kind === Watch.FdRead || kind === Watch.FdWrite

/** Far above the numbers that a child gets. */
const PARKED = 100
/** The child has the descriptors of the list and no others. Each is moved out of the way first, because the numbers overlap. */
function actionsOf({ cwd, fds }: OldSpawn): readonly object[] {
  const last = Math.max(-1, ...fds.map(({ child }) => child))
  const holes = Array.from({ length: last + 1 }, (_, fd) => fd).filter((fd) => !fds.some(({ child }) => child === fd))
  return [{ kind: "chdir", path: cwd } as object].concat(
    fds.map(({ parent }, i) => ({ kind: "dup2", oldFd: parent, newFd: PARKED + i })),
    fds.map(({ child }, i) => ({ kind: "dup2", oldFd: PARKED + i, newFd: child })),
    holes.map((fd) => ({ kind: "close", fd })),
    { kind: "closefrom", lowFd: Math.max(last + 1, FIRST_OWN_FD) },
  )
}
