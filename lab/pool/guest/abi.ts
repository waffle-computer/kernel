// A stand-in for lab/abi: just the imports dash, clear, cat, echo, head, seq, sort and wc use, over the
// shared-memory kernel. One set of functions serves every program a Worker runs, because
// everything about the current program is reached through `host.current`.
import type { Kernel } from "../kernel/kernel.ts"
import {
  Errno,
  exited,
  F,
  FD_CLOEXEC,
  FD_PREOPEN,
  FileKind,
  P,
  Signal,
  signaled,
  WOULD_BLOCK,
} from "../kernel/layout.ts"
import type { Tree } from "./files.ts"
import type { Image } from "./image.ts"

/** Thrown through the program's frames when it is over. Plain values cost no stack trace. */
export const LEAVE = Object.freeze({ reason: "the program is over" })
const KERNEL_CWD = 1
/** How libc names the current directory as a descriptor. */
const CWD_FD = -2
const PREOPEN_NAME = "/"
const FILESTAT_BYTES = 64
const FILESTAT_EXT_BYTES = 96
const FILETYPE: Partial<Record<FileKind, number>> = {
  [FileKind.Null]: 2,
  [FileKind.Terminal]: 2,
  [FileKind.Directory]: 3,
  [FileKind.Regular]: 4,
}
const MODE_DIRECTORY = 0o755
const MODE_FILE = 0o755
const FILESTAT_FIFO = 8
const FILESTAT_KNOWN = 1 | 2 | 4
const NONBLOCK = 4
const ALL_RIGHTS = 0xffff_ffff_ffff_ffffn
const NANOSECONDS = 1_000_000
const OPEN_CLOEXEC = 64
const OPEN_DIRECTORY = 2
const DUP_CLOEXEC = 1
const DUP_EXACT = 2
const WNOHANG = 1
const CLD_EXITED = 1
const CLD_KILLED = 2
const P_PID = 1
const OK = 0
const SIGNAL_IGNORE = 1
const SIGNAL_HANDLE = 2
const CLOEXEC_QUERY = 2

export interface ExecRequest {
  readonly executable: string
  readonly argv: readonly string[]
  readonly env: Readonly<Record<string, string>> | readonly string[]
}

export interface Host {
  readonly kernel: Kernel
  readonly tree: Tree
  current: Image
  /** True once the current program must not run on. */
  over: boolean
  /** Called before the Worker sleeps on behalf of the current program. */
  beforeSleep(): void
  /** Called at every checkpoint of a prepared program. */
  checkpoint(): void
  exec(request: ExecRequest, module: number): void
  /** A child's exit status reached its parent. */
  collected(): void
  /** Gets the current program ready to unwind. */
  forkReserve(): number
  readonly spins: number
  readonly trace?: (name: string, args: readonly unknown[], result: unknown) => void
}

type Call = (...args: any[]) => unknown
const decoder = new TextDecoder()

export function createImports(host: Host): Record<string, Record<string, Call>> {
  const { kernel, tree } = host
  const wait = new Int32Array(2)

  const leave = (status: number): never => {
    if (!host.over) kernel.end(host.current.slot, status)
    host.over = true
    throw LEAVE
  }
  const checkKill = () => {
    const signal = kernel.proc(host.current.slot, P.Kill)
    if (signal) leave(signaled(signal))
  }
  /** Repeats an operation until it no longer has to wait. The kernel itself never waits. */
  const waitFor = (slot: number, attempt: () => number): number => {
    for (;;) {
      const result = attempt()
      if (result !== WOULD_BLOCK) return result
      const seen = kernel.parkedAt
      host.beforeSleep()
      kernel.parkedAt = seen
      kernel.park(slot, host.spins)
      checkKill()
    }
  }
  const text = (at: number, length: number) => decoder.decode(host.current.bytes.subarray(at, at + length))
  const lookup = (dirfd: number, at: number, length: number) => {
    const path = text(at, length)
    return tree.find(path.startsWith("/") ? path : `${PREOPEN_NAME}${path}`)
  }
  const writeStat = (at: number, node: number, kind: FileKind, extended: boolean) => {
    const { view, bytes } = host.current
    bytes.fill(0, at, at + (extended ? FILESTAT_EXT_BYTES : FILESTAT_BYTES))
    view.setBigUint64(at, 1n, true)
    view.setBigUint64(at + 8, BigInt(node + 1), true)
    view.setUint8(at + 16, FILETYPE[kind] ?? 0)
    view.setBigUint64(at + 24, 1n, true)
    view.setBigUint64(at + 32, BigInt(tree.nodes[node]?.data.length ?? 0), true)
    if (!extended) return OK
    const pipe = kind === FileKind.PipeRead || kind === FileKind.PipeWrite
    view.setUint32(at + 64, FILESTAT_KNOWN | (pipe ? FILESTAT_FIFO : 0), true)
    view.setUint32(at + 68, kind === FileKind.Directory ? MODE_DIRECTORY : MODE_FILE, true)
    return OK
  }
  const statFd = (fd: number, at: number, extended: boolean) => {
    const file = kernel.file(host.current.slot, fd)
    if (file < 0) return Errno.BADF
    return writeStat(at, kernel.fileWord(file, F.Object), kernel.fileWord(file, F.Kind), extended)
  }
  const statPath = (dirfd: number, path: number, length: number, at: number, extended: boolean) => {
    const node = lookup(dirfd, path, length)
    if (node < 0) return Errno.NOENT
    return writeStat(at, node, tree.nodes[node]!.kind, extended)
  }
  const open = (dirfd: number, path: number, length: number, oflags: number, out: number) => {
    const node = lookup(dirfd, path, length)
    if (node < 0) return Errno.NOENT
    const { kind } = tree.nodes[node]!
    if (oflags & OPEN_DIRECTORY && kind !== FileKind.Directory) return Errno.NOTDIR
    const fd = kernel.open(host.current.slot, kind, node, oflags & OPEN_CLOEXEC ? FD_CLOEXEC : 0)
    if (fd < 0) return -fd
    host.current.view.setUint32(out, fd, true)
    return OK
  }
  const strings = (list: () => readonly Uint8Array[]) => ({
    sizes(count: number, size: number) {
      const { view } = host.current
      view.setUint32(count, list().length, true)
      view.setUint32(size, list().reduce((sum, value) => sum + value.length, 0), true)
      return OK
    },
    get(pointers: number, buffer: number) {
      const { view, bytes } = host.current
      let at = buffer
      for (const [index, value] of list().entries()) {
        view.setUint32(pointers + index * 4, at, true)
        bytes.set(value, at)
        at += value.length
      }
      return OK
    },
  })
  const args = strings(() => host.current.args)
  const env = strings(() => host.current.env)

  const readOnce = (slot: number, file: number, at: number, length: number): number => {
    const kind = kernel.fileWord(file, F.Kind)
    const { bytes } = host.current
    if (kind === FileKind.PipeRead) {
      const nonblocking = (kernel.fileWord(file, F.Flags) & NONBLOCK) !== 0
      const attempt = () => kernel.readPipe(slot, file, bytes, at, length)
      if (!nonblocking) return waitFor(slot, attempt)
      const result = attempt()
      return result === WOULD_BLOCK ? -Errno.AGAIN : result
    }
    if (kind === FileKind.Null || kind === FileKind.Terminal) return 0
    if (kind !== FileKind.Regular) return -Errno.BADF
    const { data } = tree.nodes[kernel.fileWord(file, F.Object)]!
    const offset = kernel.fileWord(file, F.Offset)
    const count = Math.min(length, data.length - offset)
    if (count <= 0) return 0
    bytes.set(data.subarray(offset, offset + count), at)
    kernel.setFileWord(file, F.Offset, offset + count)
    return count
  }
  const writeAll = (slot: number, file: number, at: number, length: number): number => {
    const kind = kernel.fileWord(file, F.Kind)
    if (kind === FileKind.Null || kind === FileKind.Terminal) return length
    if (kind !== FileKind.PipeWrite) return -Errno.BADF
    let done = 0
    while (done < length) {
      const from = at + done
      const left = length - done
      const count = waitFor(slot, () => kernel.writePipe(slot, file, host.current.bytes, from, left))
      if (count === -Errno.PIPE) return leave(signaled(Signal.PIPE))
      if (count < 0) return count
      done += count
    }
    return done
  }
  const vectors = (
    fd: number,
    iovs: number,
    count: number,
    out: number,
    move: (slot: number, file: number, at: number, length: number) => number,
    partial: boolean,
  ) => {
    const { slot, view } = host.current
    const file = kernel.file(slot, fd)
    if (file < 0) return Errno.BADF
    let total = 0
    for (let i = 0; i < count; i++) {
      const at = view.getUint32(iovs + i * 8, true)
      const length = view.getUint32(iovs + i * 8 + 4, true)
      if (length === 0) continue
      const moved = move(slot, file, at, length)
      if (moved < 0) return total > 0 ? OK : -moved
      total += moved
      if (partial && total > 0) break
      if (moved < length) break
    }
    view.setUint32(out, total, true)
    return OK
  }
  const waitid = (type: number, id: number, options: number, out: number) => {
    const { slot } = host.current
    const pid = type === P_PID ? id : 0
    const result = waitFor(slot, () => kernel.wait(slot, pid, !(options & WNOHANG), wait))
    if (result < 0) return result
    const [child, status] = wait as unknown as [number, number]
    const { view, bytes } = host.current
    bytes.fill(0, out, out + 20)
    if (child === 0) return 0
    host.collected()
    const killed = status & 127
    view.setInt32(out, child, true)
    view.setInt32(out + 4, killed ? CLD_KILLED : CLD_EXITED, true)
    view.setInt32(out + 8, killed || status >> 8, true)
    view.setInt32(out + 16, Signal.CHLD, true)
    return 0
  }
  const signal = (number: number, mode: number) => {
    if (number === 0) return checkKill(), 0
    const { slot } = host.current
    const bit = 1 << number
    const kind = mode & 0xff
    if (kind > SIGNAL_HANDLE) return -Errno.NOSYS
    const caught = kernel.proc(slot, P.Caught)
    const ignored = kernel.proc(slot, P.Ignored)
    const nextCaught = kind === SIGNAL_HANDLE ? caught | bit : caught & ~bit
    const nextIgnored = kind === SIGNAL_IGNORE ? ignored | bit : ignored & ~bit
    if (nextCaught !== caught) kernel.setProc(slot, P.Caught, nextCaught)
    if (nextIgnored !== ignored) kernel.setProc(slot, P.Ignored, nextIgnored)
    return 0
  }

  const calls: Record<string, Record<string, Call>> = {
    wasi_snapshot_preview1: {
      args_sizes_get: args.sizes,
      args_get: args.get,
      environ_sizes_get: env.sizes,
      environ_get: env.get,
      clock_time_get(id: number, _precision: bigint, out: number) {
        const ms = id === 0 ? Date.now() : performance.now()
        host.current.view.setBigUint64(out, BigInt(Math.round(ms * NANOSECONDS)), true)
        return OK
      },
      random_get(at: number, length: number) {
        const random = new Uint8Array(length)
        crypto.getRandomValues(random)
        host.current.bytes.set(random, at)
        return OK
      },
      fd_read: (fd: number, iovs: number, count: number, out: number) => vectors(fd, iovs, count, out, readOnce, true),
      fd_write: (fd: number, iovs: number, count: number, out: number) => vectors(fd, iovs, count, out, writeAll, false),
      fd_close: (fd: number) => -kernel.close(host.current.slot, fd),
      fd_seek: () => Errno.SPIPE,
      fd_fdstat_get(fd: number, at: number) {
        const file = kernel.file(host.current.slot, fd)
        if (file < 0 && fd !== CWD_FD) return Errno.BADF
        const kind = fd === CWD_FD ? FileKind.Directory : (kernel.fileWord(file, F.Kind) as FileKind)
        const { view, bytes } = host.current
        bytes.fill(0, at, at + 24)
        view.setUint8(at, FILETYPE[kind] ?? 0)
        view.setUint16(at + 2, fd === CWD_FD ? 0 : kernel.fileWord(file, F.Flags), true)
        view.setBigUint64(at + 8, ALL_RIGHTS, true)
        view.setBigUint64(at + 16, ALL_RIGHTS, true)
        return OK
      },
      fd_fdstat_set_flags(fd: number, flags: number) {
        const file = kernel.file(host.current.slot, fd)
        if (file < 0) return Errno.BADF
        kernel.setFileWord(file, F.Flags, flags)
        return OK
      },
      fd_filestat_get: (fd: number, at: number) => statFd(fd, at, false),
      fd_prestat_get(fd: number, at: number) {
        if (!(kernel.fdWord(host.current.slot, fd) & FD_PREOPEN)) return Errno.BADF
        host.current.view.setUint32(at, 0, true)
        host.current.view.setUint32(at + 4, PREOPEN_NAME.length, true)
        return OK
      },
      fd_prestat_dir_name(_fd: number, at: number) {
        host.current.bytes[at] = PREOPEN_NAME.charCodeAt(0)
        return OK
      },
      fd_readdir: () => Errno.NOSYS,
      path_filestat_get: (dirfd: number, _flags: number, path: number, length: number, at: number) =>
        statPath(dirfd, path, length, at, false),
      path_open: (dirfd: number, _d: number, path: number, length: number, oflags: number, _b: bigint, _i: bigint, _f: number, out: number) =>
        open(dirfd, path, length, oflags, out),
      path_readlink: () => Errno.INVAL,
      poll_oneoff: () => Errno.NOSYS,
      proc_exit: (code: number) => leave(exited(code)),
    },
    runtime_proc: {
      pipe2(out: number, flags: number) {
        const made = kernel.pipe(host.current.slot, (flags & 1) !== 0)
        if (typeof made === "number") return made
        host.current.view.setInt32(out, made[0], true)
        host.current.view.setInt32(out + 4, made[1], true)
        return 0
      },
      fd_dup: (fd: number, target: number, flags: number) =>
        kernel.dup(host.current.slot, fd, target, (flags & DUP_EXACT) !== 0, (flags & DUP_CLOEXEC) !== 0),
      fd_cloexec(fd: number, mode: number) {
        const word = kernel.fdWord(host.current.slot, fd)
        if (!word) return -Errno.BADF
        if (mode === CLOEXEC_QUERY) return word & FD_CLOEXEC ? 1 : 0
        return kernel.setCloexec(host.current.slot, fd, mode === 1)
      },
      process_id: () => kernel.proc(host.current.slot, P.Pid),
      parent_process_id() {
        const parent = kernel.proc(host.current.slot, P.Parent)
        return parent < 0 ? 1 : kernel.proc(parent, P.Pid)
      },
      prlimit: () => -Errno.NOSYS,
      kill_group: () => -Errno.SRCH,
      kill(pid: number, number: number) {
        const result = kernel.kill(pid, number)
        checkKill()
        return result
      },
      probe_process: (pid: number) => kernel.kill(pid, 0),
      setpgid: () => 0,
      getpgid: () => kernel.proc(host.current.slot, P.Group),
      waitid,
      clock_nanosleep: () => -Errno.NOSYS,
      exec(at: number, length: number) {
        const request = JSON.parse(text(at, length)) as ExecRequest
        const node = tree.find(request.executable)
        if (node < 0 || tree.nodes[node]!.module < 0) return -Errno.NOENT
        host.exec(request, tree.nodes[node]!.module)
        host.over = true
        throw LEAVE
      },
      fork_reserve: () => host.forkReserve(),
      fork_resume: () => host.current.forkResult,
      signal,
      sigsuspend: () => -Errno.NOSYS,
      signal_mask(_how: number, _set: number, old: number) {
        if (old) host.current.view.setBigUint64(old, 0n, true)
        return 0
      },
      claim_signal: () => 0,
      tty_ioctl: () => -Errno.NOTTY,
      __waffle_fatal() {
        host.checkpoint()
        checkKill()
        return 0
      },
    },
    runtime_fs: {
      umask(mask: number, previous: number) {
        const { slot, view } = host.current
        view.setUint32(previous, kernel.proc(slot, P.Umask), true)
        kernel.setProc(slot, P.Umask, mask & 0o777)
        return OK
      },
      nprocessors(at: number) {
        host.current.view.setUint32(at, 4, true)
        return OK
      },
      path_open_mode: (dirfd: number, _d: number, path: number, length: number, oflags: number, _b: bigint, _i: bigint, _f: number, _m: number, out: number) =>
        open(dirfd, path, length, oflags, out),
      fd_filestat_ext: (fd: number, at: number) => statFd(fd, at, true),
      path_filestat_ext: (dirfd: number, _flags: number, path: number, length: number, at: number) =>
        statPath(dirfd, path, length, at, true),
      path_access: (dirfd: number, path: number, length: number) => (lookup(dirfd, path, length) < 0 ? Errno.NOENT : OK),
      cwd_route: () => KERNEL_CWD,
      chdir: () => OK,
      getcwd(at: number, _capacity: number, used: number) {
        host.current.bytes[at] = PREOPEN_NAME.charCodeAt(0)
        host.current.bytes[at + 1] = 0
        host.current.view.setUint32(used, PREOPEN_NAME.length, true)
        return OK
      },
      fd_get_seals: () => Errno.INVAL,
      fd_add_seals: () => Errno.INVAL,
    },
  }
  return wrap(host, calls)
}

/** Every import first makes sure the program may still run and that the views are current. */
function wrap(host: Host, calls: Record<string, Record<string, Call>>): Record<string, Record<string, Call>> {
  const wrapped: Record<string, Record<string, Call>> = {}
  for (const [module, functions] of Object.entries(calls)) {
    const target: Record<string, Call> = (wrapped[module] = {})
    for (const [name, call] of Object.entries(functions)) {
      if (host.trace) {
        target[name] = (...args) => {
          if (host.over) throw LEAVE
          host.current.refresh()
          let result: unknown = "left"
          try {
            return (result = call(...args))
          } finally {
            host.trace!(name, args, result)
          }
        }
        continue
      }
      target[name] = (a, b, c, d, e, f, g, h, i, j) => {
        if (host.over) throw LEAVE
        host.current.refresh()
        return call(a, b, c, d, e, f, g, h, i, j)
      }
    }
  }
  return wrapped
}
