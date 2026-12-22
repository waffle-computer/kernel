import { Errno, FileType, newStat, OpenFlag, ROOT_INO, Stat, Store } from "./store.ts"

/** Ends the program: thrown by `proc_exit`, caught by `runProgram`. */
export class Exit {
  constructor(readonly code: number) {}
}

export const CallKind = {
  OPEN: "open", CLOSE: "close", READ: "read", WRITE: "write", STAT: "stat", FSTAT: "fstat", READDIR: "readdir",
  MKDIR: "mkdir", UNLINK: "unlink", RMDIR: "rmdir", RENAME: "rename", LINK: "link", SYMLINK: "symlink",
  READLINK: "readlink", UTIMES: "utimes", CHMOD: "chmod", OTHER: "other",
} as const
export type CallKind = (typeof CallKind)[keyof typeof CallKind]

/** One file call as the program made it, and what it was told. */
export interface TraceRow {
  readonly call: CallKind
  readonly args: readonly (string | number)[]
  readonly result: number
}

export interface ProgramOptions {
  readonly module: WebAssembly.Module
  readonly args: readonly string[]
  readonly store: Store
  readonly cwd: string
  readonly env?: readonly string[]
  readonly trace?: TraceRow[]
  /** Called with every import name, for a count of all calls and not only file calls. */
  readonly counts?: Map<string, number>
}
export interface ProgramResult {
  readonly code: number
  readonly stdout: Uint8Array
  readonly stderr: string
}

const AT_FDCWD = 0xfffffffe
const PREOPEN_FD = 3
const ROUTE_KERNEL = 1
const FSTFLAG = { ATIM: 1, ATIM_NOW: 2, MTIM: 4, MTIM_NOW: 8 } as const
const ALL_RIGHTS = 0x3_ffff_ffffn
const FILESTAT_EXT = { HAS_MODE: 1, HAS_OWNER: 2, HAS_BLOCKS: 4 } as const
const HIGH_WORD = 0x1_0000_0000
const NS_PER_MS = 1_000_000n

interface Fd {
  readonly kind: "file" | "dir" | "out" | "null"
  readonly handle: number
  readonly ino: number
  position: number
  readonly append: boolean
  readonly out: Uint8Array[] | undefined
}

/** One char per byte. Paths are short, so a loop beats a decoder in every engine. */
export function binaryString(bytes: Uint8Array, at: number, length: number): string {
  let text = ""
  for (let i = at; i < at + length; i++) text += String.fromCharCode(bytes[i]!)
  return text
}
export function writeBinary(bytes: Uint8Array, at: number, text: string): void {
  for (let i = 0; i < text.length; i++) bytes[at + i] = text.charCodeAt(i)
}
const encoder = new TextEncoder()
const toBinary = (text: string): string => {
  const bytes = encoder.encode(text)
  return binaryString(bytes, 0, bytes.length)
}

/** The guest imports `cp`, `find` and `rg` need, over a `Store`. */
export class Host {
  readonly stdout: Uint8Array[] = []
  readonly stderr: Uint8Array[] = []
  private memory!: WebAssembly.Memory
  private u8 = new Uint8Array(0)
  private view = new DataView(new ArrayBuffer(0))
  private readonly fds: (Fd | undefined)[] = []
  private readonly stat = newStat()
  private readonly cwd: string
  private readonly cwdHandle: number
  private readonly cwdIno: number
  private readonly cwdFd: Fd
  private readonly args: readonly Uint8Array[]
  private readonly env: readonly Uint8Array[]
  private readonly store: Store

  constructor(private readonly options: ProgramOptions) {
    this.store = options.store
    this.cwd = toBinary(options.cwd)
    // As long as it is open, it keeps its row.
    this.cwdHandle = this.store.open(ROOT_INO, this.cwd, OpenFlag.READ | OpenFlag.DIRECTORY, 0)
    if (this.cwdHandle < 0) throw new Error(`cwd ${options.cwd}: errno ${-this.cwdHandle}`)
    this.cwdIno = this.store.inoOf(this.cwdHandle)
    this.cwdFd = { kind: "dir", handle: -1, ino: this.cwdIno, position: 0, append: false, out: undefined }
    this.args = options.args.map((a) => encoder.encode(`${a}\0`))
    this.env = (options.env ?? ["PATH=/usr/bin:/bin", "HOME=/home/user", "LC_ALL=C"]).map((a) => encoder.encode(`${a}\0`))
    this.fds.push(
      { kind: "null", handle: -1, ino: 0, position: 0, append: false, out: undefined },
      { kind: "out", handle: -1, ino: 0, position: 0, append: true, out: this.stdout },
      { kind: "out", handle: -1, ino: 0, position: 0, append: true, out: this.stderr },
      { kind: "dir", handle: -1, ino: ROOT_INO, position: 0, append: false, out: undefined },
    )
  }

  bind(memory: WebAssembly.Memory): void {
    this.memory = memory
  }

  closeAll(): void {
    for (const fd of this.fds) if (fd && fd.handle >= 0) this.store.close(fd.handle)
    this.store.close(this.cwdHandle)
    this.fds.length = 0
  }

  imports(module: WebAssembly.Module): WebAssembly.Imports {
    const table = this.table()
    const out: Record<string, Record<string, WebAssembly.ImportValue>> = {}
    for (const { module: from, name } of WebAssembly.Module.imports(module)) {
      const call = table[name]
      if (!call) throw new Error(`no import ${from}.${name}`)
      out[from] ??= {}
      out[from][name] = this.options.counts ? this.counted(name, call) : call
    }
    return out
  }

  private counted(name: string, call: (...args: never[]) => unknown): WebAssembly.ImportValue {
    const counts = this.options.counts!
    return (...args: never[]) => {
      counts.set(name, (counts.get(name) ?? 0) + 1)
      return call(...args)
    }
  }

  private note(call: CallKind, args: readonly (string | number)[], result: number): void {
    this.options.trace?.push({ call, args, result })
  }

  private sync(): Uint8Array {
    if (this.u8.buffer !== this.memory.buffer) {
      this.u8 = new Uint8Array(this.memory.buffer)
      this.view = new DataView(this.memory.buffer)
    }
    return this.u8
  }

  private path(at: number, length: number): string {
    return binaryString(this.sync(), at >>> 0, length)
  }

  /** The inode a path starts at, or -errno. */
  private base(dirfd: number): number {
    if (dirfd >>> 0 === AT_FDCWD) return this.cwdIno
    const fd = this.fds[dirfd]
    if (!fd) return -Errno.BADF
    return fd.kind === "dir" ? fd.ino : -Errno.NOTDIR
  }

  private install(fd: Fd): number {
    let slot = 0
    while (this.fds[slot]) slot++
    this.fds[slot] = fd
    return slot
  }

  private openAt(dirfd: number, dirflags: number, path: string, oflags: number, rights: bigint, fdflags: number, mode: number, out: number): number {
    const dir = this.base(dirfd)
    if (dir < 0) return -dir
    let flags = oflags & (OpenFlag.CREAT | OpenFlag.DIRECTORY | OpenFlag.EXCL | OpenFlag.TRUNC | OpenFlag.WRITE | OpenFlag.PATH)
    if ((dirflags & 1) === 0) flags |= OpenFlag.NOFOLLOW
    if ((fdflags & 1) !== 0) flags |= OpenFlag.APPEND
    if ((rights & 2n) !== 0n) flags |= OpenFlag.READ
    if (path === "/dev/null") return this.give(out, { kind: "null", handle: -1, ino: 0, position: 0, append: false, out: undefined })
    const handle = this.store.open(dir, path, flags, mode & 0o755)
    this.note(CallKind.OPEN, [dir, path, flags, mode & 0o755], handle)
    if (handle < 0) return -handle
    this.store.fstat(handle, this.stat)
    return this.give(out, {
      kind: this.stat.type === FileType.DIR ? "dir" : "file", handle, ino: this.stat.row,
      position: 0, append: (flags & OpenFlag.APPEND) !== 0, out: undefined,
    })
  }

  private give(at: number, fd: Fd): number {
    const slot = this.install(fd)
    this.sync()
    this.view.setUint32(at, slot, true)
    return 0
  }

  private putStat(at: number, stat: Stat): void {
    const v = this.view
    this.sync().fill(0, at, at + 64)
    v.setUint32(at, 1, true)
    putU64(v, at + 8, stat.ino)
    v.setUint8(at + 16, stat.type)
    putU64(v, at + 24, stat.nlink)
    putU64(v, at + 32, stat.size)
    putTime(v, at + 40, stat.atime)
    putTime(v, at + 48, stat.mtime)
    putTime(v, at + 56, stat.ctime)
  }

  private putStatExt(at: number, stat: Stat): void {
    this.sync()
    this.putStat(at, stat)
    const v = this.view
    v.setUint32(at + 64, FILESTAT_EXT.HAS_MODE | FILESTAT_EXT.HAS_OWNER | FILESTAT_EXT.HAS_BLOCKS, true)
    v.setUint32(at + 68, stat.mode, true)
    v.setUint32(at + 72, stat.uid, true)
    v.setUint32(at + 76, stat.gid, true)
    putU64(v, at + 80, stat.type === FileType.FILE ? Math.ceil(stat.size / 4096) * 8 : 0)
    putU64(v, at + 88, 0)
  }

  private pathStat(dirfd: number, flags: number, at: number, length: number, out: number, ext: boolean): number {
    const dir = this.base(dirfd)
    if (dir < 0) return -dir
    const path = this.path(at, length)
    const errno = this.store.stat(dir, path, (flags & 1) !== 0, this.stat)
    this.note(CallKind.STAT, [dir, path, flags & 1], errno)
    if (errno !== 0) return -errno
    if (ext) this.putStatExt(out, this.stat)
    else this.putStat(out, this.stat)
    return 0
  }

  private fdStat(fd: number, out: number, ext: boolean): number {
    const file = this.fds[fd]
    if (!file) return Errno.BADF
    const stat = this.describe(file)
    this.sync()
    if (ext) this.putStatExt(out, stat)
    else this.putStat(out, stat)
    return 0
  }

  private describe(file: Fd): Stat {
    if (file.handle >= 0) {
      this.note(CallKind.FSTAT, [file.handle], this.store.fstat(file.handle, this.stat))
      return this.stat
    }
    if (file.kind === "dir") {
      this.store.stat(file.ino, ".", true, this.stat)
      return this.stat
    }
    return Object.assign(newStat(), { type: FileType.CHAR, mode: 0o666, nlink: 1 })
  }

  /** Run `io` over each guest span until one comes back short. */
  private vector(iovs: number, count: number, done: number, io: (span: Uint8Array) => number): number {
    const u8 = this.sync()
    let total = 0
    for (let i = 0; i < count; i++) {
      const at = this.view.getUint32(iovs + i * 8, true)
      const length = this.view.getUint32(iovs + i * 8 + 4, true)
      if (length === 0) continue
      const n = io(u8.subarray(at, at + length))
      if (n < 0) return total > 0 ? this.put32(done, total) : -n
      total += n
      if (n < length) break
    }
    return this.put32(done, total)
  }

  private put32(at: number, value: number): number {
    this.view.setUint32(at, value, true)
    return 0
  }

  private strings(list: readonly Uint8Array[], pointers: number, buffer: number): number {
    const u8 = this.sync()
    let at = buffer
    for (let i = 0; i < list.length; i++) {
      this.view.setUint32(pointers + i * 4, at, true)
      u8.set(list[i]!, at)
      at += list[i]!.length
    }
    return 0
  }

  private sizes(list: readonly Uint8Array[], count: number, bytes: number): number {
    this.sync()
    this.view.setUint32(count, list.length, true)
    return this.put32(bytes, list.reduce((sum, s) => sum + s.length, 0))
  }

  private readdir(fd: number, buffer: number, length: number, cookie: number, used: number): number {
    const file = this.fds[fd]
    if (!file) return Errno.BADF
    if (file.kind !== "dir" || file.handle < 0) return Errno.NOTDIR
    const u8 = this.sync()
    const v = this.view
    let at = 0
    const result = this.store.readdir(file.handle, cookie, (name, ino, type, next) => {
      const head = Math.min(24, length - at)
      if (head < 24) {
        at = length
        return false
      }
      putU64(v, buffer + at, next)
      putU64(v, buffer + at + 8, ino)
      v.setUint32(buffer + at + 16, name.length, true)
      v.setUint32(buffer + at + 20, type, true)
      const fit = Math.min(name.length, length - at - 24)
      for (let i = 0; i < fit; i++) u8[buffer + at + 24 + i] = name.charCodeAt(i)
      at += 24 + fit
      return fit === name.length
    })
    this.note(CallKind.READDIR, [file.handle, cookie, length], result < 0 ? result : at)
    if (result < 0) return -result
    return this.put32(used, at)
  }

  private twoPaths(call: CallKind, run: (a: number, from: string, b: number, to: string) => number, fromFd: number, from: string, toFd: number, to: string): number {
    const a = this.base(fromFd)
    const b = this.base(toFd)
    if (a < 0 || b < 0) return Errno.BADF
    const result = run(a, from, b, to)
    this.note(call, [a, from, b, to], result)
    return -result
  }

  private onePath(call: CallKind, dirfd: number, at: number, length: number, run: (dir: number, path: string) => number): number {
    const dir = this.base(dirfd)
    if (dir < 0) return -dir
    const path = this.path(at, length)
    const result = run(dir, path)
    this.note(call, [dir, path], result)
    return -result
  }

  private table(): Record<string, (...args: never[]) => unknown> {
    const store = this.store
    const table = {
      random_get: (at: number, length: number) => {
        this.sync().fill(7, at, at + length)
        return 0
      },
      args_sizes_get: (count: number, bytes: number) => this.sizes(this.args, count, bytes),
      args_get: (pointers: number, buffer: number) => this.strings(this.args, pointers, buffer),
      environ_sizes_get: (count: number, bytes: number) => this.sizes(this.env, count, bytes),
      environ_get: (pointers: number, buffer: number) => this.strings(this.env, pointers, buffer),
      clock_time_get: (_id: number, _precision: bigint, at: number) => {
        this.sync()
        this.view.setBigUint64(at, BigInt(Math.round(Date.now() * 1e3)) * 1000n, true)
        return 0
      },
      fd_close: (fd: number) => {
        const file = this.fds[fd]
        if (!file) return Errno.BADF
        this.fds[fd] = undefined
        if (file.handle < 0) return 0
        const result = store.close(file.handle)
        this.note(CallKind.CLOSE, [file.handle], result)
        return -result
      },
      fd_fdstat_get: (fd: number, at: number) => {
        const file = fd >>> 0 === AT_FDCWD ? this.cwdFd : this.fds[fd]
        if (!file) return Errno.BADF
        this.sync().fill(0, at, at + 24)
        const type = file.kind === "file" ? FileType.FILE : file.kind === "dir" ? FileType.DIR : FileType.CHAR
        this.view.setUint8(at, type)
        this.view.setUint16(at + 2, file.append ? 1 : 0, true)
        this.view.setBigUint64(at + 8, ALL_RIGHTS, true)
        this.view.setBigUint64(at + 16, ALL_RIGHTS, true)
        return 0
      },
      fd_fdstat_set_flags: () => 0,
      fd_filestat_get: (fd: number, at: number) => this.fdStat(fd, at, false),
      fd_filestat_ext: (fd: number, at: number, length: number) => (length === 96 ? this.fdStat(fd, at, true) : Errno.INVAL),
      fd_filestat_set_times: (fd: number, atim: bigint, mtim: bigint, flags: number) => {
        const file = this.fds[fd]
        if (!file || file.handle < 0) return Errno.BADF
        const atime = pickTime(flags, FSTFLAG.ATIM, FSTFLAG.ATIM_NOW, atim)
        const mtime = pickTime(flags, FSTFLAG.MTIM, FSTFLAG.MTIM_NOW, mtim)
        const result = store.utimes(file.handle, atime, mtime)
        this.note(CallKind.UTIMES, [file.handle, atime, mtime], result)
        return -result
      },
      fd_prestat_get: (fd: number, at: number) => {
        if (fd !== PREOPEN_FD || !this.fds[fd]) return Errno.BADF
        this.sync()
        this.view.setUint32(at, 0, true)
        return this.put32(at + 4, 1)
      },
      fd_prestat_dir_name: (fd: number, at: number) => {
        if (fd !== PREOPEN_FD) return Errno.BADF
        this.sync()[at] = 47
        return 0
      },
      fd_read: (fd: number, iovs: number, count: number, done: number) => {
        const file = this.fds[fd]
        if (!file) return Errno.BADF
        if (file.kind === "null") return this.vector(iovs, count, done, () => 0)
        if (file.kind === "dir") return Errno.ISDIR
        return this.vector(iovs, count, done, (span) => {
          const n = store.read(file.handle, span, file.position)
          this.note(CallKind.READ, [file.handle, span.length, file.position], n)
          if (n > 0) file.position += n
          return n
        })
      },
      fd_write: (fd: number, iovs: number, count: number, done: number) => {
        const file = this.fds[fd]
        if (!file) return Errno.BADF
        if (file.kind === "null") return this.vector(iovs, count, done, (span) => span.length)
        if (file.out) {
          return this.vector(iovs, count, done, (span) => file.out!.push(span.slice()) && span.length)
        }
        return this.vector(iovs, count, done, (span) => {
          const n = store.write(file.handle, span, file.append ? -1 : file.position)
          this.note(CallKind.WRITE, [file.handle, span.length, file.append ? -1 : file.position], n)
          if (n > 0) file.position += n
          return n
        })
      },
      fd_seek: (fd: number, offset: bigint, whence: number, at: number) => {
        const file = this.fds[fd]
        if (!file || file.kind !== "file") return Errno.BADF
        const from = whence === 0 ? 0 : whence === 1 ? file.position : store.size(file.handle)
        file.position = from + Number(offset)
        this.sync()
        putU64(this.view, at, file.position)
        return 0
      },
      fd_readdir: (fd: number, buffer: number, length: number, cookie: bigint, used: number) =>
        this.readdir(fd, buffer, length, Number(cookie), used),
      path_create_directory: (fd: number, at: number, n: number) => this.onePath(CallKind.MKDIR, fd, at, n, (d, p) => store.mkdir(d, p, 0o700)),
      path_create_directory_mode: (fd: number, at: number, n: number, mode: number) =>
        this.onePath(CallKind.MKDIR, fd, at, n, (d, p) => store.mkdir(d, p, mode & ~0o022)),
      path_filestat_get: (fd: number, flags: number, at: number, n: number, out: number) => this.pathStat(fd, flags, at, n, out, false),
      path_filestat_ext: (fd: number, flags: number, at: number, n: number, out: number, size: number) =>
        size === 96 ? this.pathStat(fd, flags, at, n, out, true) : Errno.INVAL,
      path_filestat_set_mode: (fd: number, at: number, n: number, _flags: number, mode: number) =>
        this.onePath(CallKind.CHMOD, fd, at, n, (d, p) => store.chmod(d, p, mode & 0o7777)),
      path_open: (fd: number, dirflags: number, at: number, n: number, oflags: number, base: bigint, _inherit: bigint, fdflags: number, out: number) =>
        this.openAt(fd, dirflags, this.path(at, n), oflags, base, fdflags, 0o600, out),
      path_open_mode: (fd: number, dirflags: number, at: number, n: number, oflags: number, base: bigint, _inherit: bigint, fdflags: number, mode: number, out: number) =>
        this.openAt(fd, dirflags, this.path(at, n), oflags, base, fdflags, mode, out),
      path_readlink: (fd: number, at: number, n: number, buffer: number, length: number, used: number) => {
        const dir = this.base(fd)
        if (dir < 0) return -dir
        const target = store.readlink(dir, this.path(at, n))
        this.note(CallKind.READLINK, [dir, this.path(at, n)], typeof target === "number" ? target : 0)
        if (typeof target === "number") return -target
        const fit = Math.min(length, target.length)
        writeBinary(this.sync(), buffer, target.slice(0, fit))
        return this.put32(used, fit)
      },
      path_link: (from: number, _flags: number, a: number, an: number, to: number, b: number, bn: number) =>
        this.twoPaths(CallKind.LINK, (x, p, y, q) => store.link(x, p, y, q), from, this.path(a, an), to, this.path(b, bn)),
      path_rename: (from: number, a: number, an: number, to: number, b: number, bn: number) =>
        this.twoPaths(CallKind.RENAME, (x, p, y, q) => store.rename(x, p, y, q), from, this.path(a, an), to, this.path(b, bn)),
      path_symlink: (a: number, an: number, fd: number, b: number, bn: number) =>
        this.onePath(CallKind.SYMLINK, fd, b, bn, (d, p) => store.symlink(this.path(a, an), d, p)),
      path_unlink_file: (fd: number, at: number, n: number) => this.onePath(CallKind.UNLINK, fd, at, n, (d, p) => store.unlink(d, p)),
      path_remove_directory: (fd: number, at: number, n: number) => this.onePath(CallKind.RMDIR, fd, at, n, (d, p) => store.rmdir(d, p)),
      poll_oneoff: () => Errno.NOSYS,
      sched_yield: () => 0,
      proc_exit: (code: number) => {
        throw new Exit(code)
      },
      signal: () => 0,
      prlimit: (_pid: number, _resource: number, _next: number, old: number) => {
        if (old !== 0) this.sync().fill(255, old, old + 16)
        return 0
      },
      clock_nanosleep: () => 0,
      fd_dup: () => -Errno.NOSYS,
      fd_cloexec: () => 0,
      fd_get_seals: () => Errno.INVAL,
      fd_add_seals: () => Errno.INVAL,
      nprocessors: (at: number) => {
        this.sync()
        return this.put32(at, 1)
      },
      cwd_route: () => ROUTE_KERNEL,
      getcwd: (buffer: number, capacity: number, used: number) => {
        if (capacity < this.cwd.length) return 68
        writeBinary(this.sync(), buffer, this.cwd)
        return this.put32(used, this.cwd.length)
      },
      __waffle_fatal: () => 0,
    }
    return table as unknown as Record<string, (...args: never[]) => unknown>
  }
}

function putU64(view: DataView, at: number, value: number): void {
  view.setUint32(at, value >>> 0, true)
  view.setUint32(at + 4, Math.floor(value / HIGH_WORD), true)
}
/** `ms` as nanoseconds. Splitting it avoids a BigInt per time. */
function putTime(view: DataView, at: number, ms: number): void {
  const whole = Math.floor(ms)
  const high = Math.floor(whole / 1000)
  // ns = high * 1e9 + rest, in two 32-bit halves.
  const rest = (whole - high * 1000) * 1e6 + Math.round((ms - whole) * 1e6)
  const low = (high % HIGH_WORD) * 1e9
  const lowWord = low % HIGH_WORD
  const sum = lowWord + rest
  view.setUint32(at, sum >>> 0, true)
  view.setUint32(at + 4, Math.floor(low / HIGH_WORD) + Math.floor(sum / HIGH_WORD), true)
}

function pickTime(flags: number, set: number, now: number, value: bigint): number {
  if ((flags & now) !== 0) return Date.now()
  return (flags & set) !== 0 ? Number(value / 1000n) / 1000 : Number.NaN
}

export function runProgram(options: ProgramOptions): ProgramResult {
  const host = new Host(options)
  const instance = new WebAssembly.Instance(options.module, host.imports(options.module))
  host.bind(instance.exports.memory as WebAssembly.Memory)
  let code = 0
  try {
    ;(instance.exports._start as () => void)()
  } catch (error) {
    if (!(error instanceof Exit)) throw error
    code = error.code
  } finally {
    host.closeAll()
  }
  return { code, stdout: concat(host.stdout), stderr: new TextDecoder().decode(concat(host.stderr)) }
}

export function concat(parts: readonly Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((sum, p) => sum + p.length, 0))
  let at = 0
  for (const p of parts) {
    out.set(p, at)
    at += p.length
  }
  return out
}
void NS_PER_MS
