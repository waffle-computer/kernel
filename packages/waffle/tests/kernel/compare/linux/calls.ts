/** How the imports of a program are made on Linux: for each one its system call, and its answer in the form that programs of Waffle get. */
import {
  ChildCode,
  FdFlag,
  Open,
  RIGHT_READ,
  RIGHT_WRITE,
  SetTime,
  SignalMode,
  WaitId,
  WaitOption,
  Whence,
} from "../../../../kernel/abi/wire.ts"
import { failureOf } from "../../../../kernel/lane/shapes.ts"
import { DupFlag, FOLLOW } from "../../../../kernel/abi/file-calls.ts"
import { Ioctl } from "../../../../kernel/tables/termios.ts"
import { type Answer, importOf } from "../program.ts"
import { Call, Failed, NotOnLinux, Unanswered } from "./call.ts"
import { At, EXIT_CODE_AT, Fcntl, O, Stat, Sys, Utime } from "./numbers.ts"
import { readdir, writeStat } from "./results.ts"
import { type Caller, nap, Own, type Sandbox } from "./sandbox.ts"
import { ioctl, openMaster, ptyFlags } from "./terminals.ts"

const OWN_CWD = -2
const WORD_BYTES = 4
const FIFO = 0o010000
/** The mode that Preview 1's own call asks for. */
const OWN_ONLY = 0o700
const NS_PER_S = 1_000_000_000n
/** What a terminal does with its bytes it does a little later. */
const TERMINAL_MS = 2
const dirOf = (fd: number): number => (fd === OWN_CWD ? At.CWD : fd)

function openFlags(oflags: number, rights: number, fdflags: number, follow: number): number {
  const [reads, writes] = [(rights & RIGHT_READ) !== 0, (rights & RIGHT_WRITE) !== 0]
  const wanted: readonly (readonly [boolean, number])[] = [
    [writes && reads, O.RDWR],
    [writes && !reads, O.WRONLY],
    [(oflags & Open.CREAT) !== 0, O.CREAT],
    [(oflags & Open.DIRECTORY) !== 0, O.DIRECTORY],
    [(oflags & Open.EXCL) !== 0, O.EXCL],
    [(oflags & Open.TRUNC) !== 0, O.TRUNC],
    [(oflags & Open.NOCTTY) !== 0, O.NOCTTY],
    [(oflags & Open.CLOEXEC) !== 0, O.CLOEXEC],
    [(oflags & Open.PATH) !== 0, O.PATH],
    [(fdflags & FdFlag.APPEND) !== 0, O.APPEND],
    [(fdflags & FdFlag.NONBLOCK) !== 0, O.NONBLOCK],
    [(fdflags & FdFlag.DSYNC) !== 0, O.DSYNC],
    [(fdflags & (FdFlag.SYNC | FdFlag.RSYNC)) !== 0, O.SYNC],
    [(follow & FOLLOW) === 0, O.NOFOLLOW],
  ]
  return wanted.reduce((flags, [isSet, flag]) => (isSet ? flags | flag : flags), 0)
}
/** The two times for `utimensat`. */
function timesFor(call: Call, access: bigint, change: bigint, how: number): number {
  const known = SetTime.ATIME | SetTime.ATIME_NOW | SetTime.MTIME | SetTime.MTIME_NOW
  const isTwice = (one: number): boolean => (how & one) === one
  if (
    (how & ~known) !== 0 ||
    isTwice(SetTime.ATIME | SetTime.ATIME_NOW) ||
    isTwice(SetTime.MTIME | SetTime.MTIME_NOW)
  )
    throw new NotOnLinux("times that no program there can ask for")
  const time = (value: bigint, given: number, now: number): readonly [bigint, bigint] => {
    if (how & now) return [0n, BigInt(Utime.NOW)]
    if (!(how & given)) return [0n, BigInt(Utime.OMIT)]
    const part = ((value % NS_PER_S) + NS_PER_S) % NS_PER_S
    return [(value - part) / NS_PER_S, part]
  }
  const words = time(access, SetTime.ATIME, SetTime.ATIME_NOW).concat(
    time(change, SetTime.MTIME, SetTime.MTIME_NOW),
  )
  return call.give(new Uint8Array(BigInt64Array.from(words).buffer))
}

type Args = readonly number[]
type Made = (call: Call, args: Args, longs: readonly bigint[]) => number
function moves(number: number, isRead: boolean, hasPlace: boolean): Made {
  return (call, args) => {
    const [fd, list, count] = args as [number, number, number]
    const { list: pieces, places } = call.pieces(list, count)
    const place = hasPlace ? [args[3]!, 0] : []
    const moved = call.sys(number, fd, pieces, count, ...place)
    if (isRead) {
      let left = moved
      for (const { at, to, length } of places) {
        const part = Math.min(left, length)
        if (to !== undefined) call.write(at, call.at(to, part))
        left -= part
      }
    }
    call.word(args.at(-1)!, moved)
    return 0
  }
}
const path = (args: Args, at: number, call: Call): number => call.text(args[at]!, args[at + 1]!)
const plain =
  (number: number): Made =>
  (call, args) =>
    call.sys(number, ...args)

/** The fields of `siginfo` that `waitid` fills in. */
const INFO = { CODE: 8, PID: 16, STATUS: 24, BYTES: 128, SIGNO: 0, TOLD: 20 } as const
function waitid(call: Call, args: Args): number {
  const [type, id, options, out] = args as [number, number, number, number]
  const bytes = call.told(
    INFO.BYTES,
    (at) => call.sys(Sys.WAITID, type, id, at, options & ~WaitOption.WUSAGE, 0),
    call.holds(out, INFO.TOLD),
  )
  const info = new DataView(bytes.buffer)
  const fields = [INFO.PID, INFO.CODE, INFO.STATUS].map((field) => info.getInt32(field, true))
  const pid = fields[0]!
  call.write(
    out,
    new Uint8Array(
      Int32Array.from(
        pid === 0 ? [0, 0, 0, 0, 0] : fields.concat(0, info.getInt32(INFO.SIGNO, true)),
      ).buffer,
    ),
  )
  return 0
}
/** How a child is over, as `waitpid` tells it to this parent. Somebody can still wait for it. */
export function endOf(sandbox: Sandbox, parent: Caller, child: number): number {
  const call = new Call(sandbox, parent, new Uint8Array(0))
  const options = WaitOption.EXITED | WaitOption.NOWAIT
  const bytes = call.told(INFO.BYTES, (at) =>
    call.sys(Sys.WAITID, WaitId.PID, child, at, options, 0),
  )
  const info = new DataView(bytes.buffer)
  const status = info.getInt32(INFO.STATUS, true)
  return info.getInt32(INFO.CODE, true) === ChildCode.EXITED ? status << EXIT_CODE_AT : status
}
const [SIGACTION_BYTES, MASK_BYTES] = [32, 8] as const
function signal(call: Call, args: Args): number {
  const [number, mode] = args as [number, number]
  if (mode === SignalMode.HANDLE) return call.sys(Own.HANDLE, number)
  if (mode !== SignalMode.DEFAULT && mode !== SignalMode.IGNORE)
    throw new NotOnLinux("a mode of `signal` that only Waffle has")
  const action = new Uint8Array(SIGACTION_BYTES)
  action[0] = mode
  return call.sys(Sys.SIGACTION, number, call.give(action), 0, MASK_BYTES)
}
function signalMask(call: Call, args: Args): number {
  const [how, set, old] = args as [number, number, number]
  const given = set === 0 ? 0 : call.bytes(set, MASK_BYTES)
  const make = (at: number): number => call.sys(Sys.SIGPROCMASK, how, given, at, MASK_BYTES)
  if (old === 0) return make(0)
  call.result(old, MASK_BYTES, make)
  return 0
}
function readlink(call: Call, args: Args): number {
  const [dir, , , out, room, used] = args as [number, number, number, number, number, number]
  let count = 0
  const bytes = call.told(
    room,
    (at) => (count = call.sys(Sys.READLINKAT, dirOf(dir), path(args, 1, call), at, room)),
    call.holds(out, room),
  )
  call.write(out, bytes.subarray(0, count))
  call.word(used, count)
  return 0
}

export const CALLS: Readonly<Record<string, Made>> = {
  fd_close: plain(Sys.CLOSE),
  fd_sync: plain(Sys.FSYNC),
  fd_datasync: plain(Sys.FDATASYNC),
  sync: plain(Sys.SYNC),
  dup: plain(Sys.DUP),
  fchdir: plain(Sys.FCHDIR),
  getpgid: plain(Sys.GETPGID),
  getsid: plain(Sys.GETSID),
  setpgid: plain(Sys.SETPGID),
  setsid: plain(Sys.SETSID),
  getpid: plain(Sys.GETPID),
  process_id: plain(Sys.GETPID),
  parent_process_id: plain(Sys.GETPPID),
  kill: plain(Sys.KILL),
  probe_process: (call, [pid]) => call.sys(Sys.KILL, pid!, 0),
  kill_group: (call, [group, number]) => call.sys(Sys.KILL, -group!, number!),
  fd_filestat_set_mode: (call, [fd, mode]) => call.sys(Sys.FCHMOD, fd!, mode!),
  fd_filestat_set_size: (call, [fd, size]) => call.sys(Sys.FTRUNCATE, fd!, size!),
  chdir: (call, args) => call.sys(Sys.CHDIR, path(args, 0, call)),
  umask: (call, [mask, out]) => {
    call.needs(out!, WORD_BYTES)
    call.word(out!, call.sys(Sys.UMASK, mask!))
    return 0
  },
  fd_dup: (call, [fd, target, how]) => {
    const cloexec = (how! & DupFlag.CLOEXEC) !== 0
    if (how! & DupFlag.EXACT) {
      return call.sys(Sys.DUP3, fd!, target!, cloexec ? O.CLOEXEC : 0)
    }
    return call.sys(Sys.FCNTL, fd!, cloexec ? Fcntl.DUPFD_CLOEXEC : Fcntl.DUPFD, target!)
  },
  // Both have to be open, and the flag goes along.
  fd_renumber: (call, [from, to]) => {
    call.sys(Sys.FCNTL, to!, Fcntl.GETFD)
    const closes = call.sys(Sys.FCNTL, from!, Fcntl.GETFD)
    if (from === to) return 0
    call.sys(Sys.DUP3, from!, to!, closes ? O.CLOEXEC : 0)
    return call.sys(Sys.CLOSE, from!)
  },
  fd_cloexec: (call, [fd, mode]) => {
    const QUERY = 2
    if (mode === QUERY) return call.sys(Sys.FCNTL, fd!, Fcntl.GETFD)
    return call.sys(Sys.FCNTL, fd!, Fcntl.SETFD, mode!)
  },
  fd_fdstat_set_flags: (call, [fd, flags]) => {
    const [appends, waits] = [flags! & FdFlag.APPEND, flags! & FdFlag.NONBLOCK]
    return call.sys(
      Sys.FCNTL,
      fd!,
      Fcntl.SETFL,
      (appends ? O.APPEND : 0) | (waits ? O.NONBLOCK : 0),
    )
  },
  pipe2: (call, [out, flags]) => {
    const TWO = 8
    call.result(out!, TWO, (at) => call.sys(Sys.PIPE2, at, flags! & 1 ? O.CLOEXEC : 0))
    return 0
  },
  fd_read: moves(Sys.READV, true, false),
  fd_write: moves(Sys.WRITEV, false, false),
  fd_pread: moves(Sys.PREADV, true, true),
  fd_pwrite: moves(Sys.PWRITEV, false, true),
  fd_seek: (call, [fd, offset, whence, out]) => {
    if (whence! > Whence.END) throw new NotOnLinux("a way to seek that WASI doesn't have")
    call.long(out!, call.sys(Sys.LSEEK, fd!, offset!, whence!))
    return 0
  },
  fd_tell: (call, [fd, out]) => {
    call.long(out!, call.sys(Sys.LSEEK, fd!, 0, 1))
    return 0
  },
  fd_readdir: (call, args) => readdir(call, args[0]!, args[1]!, args[2]!, args[3]!, args[4]!),
  fd_filestat_get: (call, [fd, out]) => writeStat(call, out!, statOf(call, fd!)),
  fd_filestat_ext: (call, [fd, out, room]) => writeStat(call, out!, statOf(call, fd!), room),
  path_filestat_get: (call, args) => writeStat(call, args[4]!, statAt(call, args)),
  path_filestat_ext: (call, args) => writeStat(call, args[4]!, statAt(call, args), args[5]),
  fd_filestat_set_times: (call, [fd, , , how], [access, change]) =>
    call.sys(Sys.UTIMENSAT, fd!, 0, timesFor(call, access!, change!, how!), 0),
  path_filestat_set_times: (call, args, [access, change]) => {
    const times = timesFor(call, access!, change!, args[6]!)
    const flags = args[1]! & FOLLOW ? 0 : At.NOFOLLOW
    return call.sys(Sys.UTIMENSAT, dirOf(args[0]!), path(args, 2, call), times, flags)
  },
  path_open_mode: (call, args) => {
    const [dir, follow, , , oflags, rights, , fdflags, mode, out] = args as number[]
    call.needs(out!, WORD_BYTES)
    const flags = openFlags(oflags!, rights!, fdflags!, follow!)
    call.word(out!, call.sys(Sys.OPENAT, dirOf(dir!), path(args, 2, call), flags, mode!))
    return 0
  },
  path_mkfifo: (call, args) =>
    call.sys(Sys.MKNODAT, dirOf(args[0]!), path(args, 1, call), FIFO | args[3]!, 0),
  path_create_directory_mode: (call, args) =>
    call.sys(Sys.MKDIRAT, dirOf(args[0]!), path(args, 1, call), args[3]!),
  path_create_directory: (call, args) =>
    call.sys(Sys.MKDIRAT, dirOf(args[0]!), path(args, 1, call), OWN_ONLY),
  path_remove_directory: (call, args) =>
    call.sys(Sys.UNLINKAT, dirOf(args[0]!), path(args, 1, call), At.REMOVEDIR),
  path_unlink_file: (call, args) => call.sys(Sys.UNLINKAT, dirOf(args[0]!), path(args, 1, call), 0),
  path_rename: (call, args) =>
    call.sys(
      Sys.RENAMEAT,
      dirOf(args[0]!),
      path(args, 1, call),
      dirOf(args[3]!),
      path(args, 4, call),
    ),
  path_link: (call, args) => {
    const flags = args[1]! & FOLLOW ? At.FOLLOW : 0
    const [from, to] = [path(args, 2, call), path(args, 5, call)]
    return call.sys(Sys.LINKAT, dirOf(args[0]!), from, dirOf(args[4]!), to, flags)
  },
  path_symlink: (call, args) =>
    call.sys(Sys.SYMLINKAT, path(args, 0, call), dirOf(args[2]!), path(args, 3, call)),
  path_readlink: readlink,
  path_filestat_set_mode: (call, args) => {
    const [dir, , , follow, mode] = args as number[]
    if (follow! & FOLLOW) return call.sys(Sys.FCHMODAT, dirOf(dir!), path(args, 1, call), mode!)
    return call.sys(Sys.FCHMODAT2, dirOf(dir!), path(args, 1, call), mode!, At.NOFOLLOW)
  },
  path_access: (call, args) => {
    const flags = At.EACCESS | (args[4]! & FOLLOW ? 0 : At.NOFOLLOW)
    return call.sys(Sys.FACCESSAT2, dirOf(args[0]!), path(args, 1, call), args[3]!, flags)
  },
  path_truncate: (call, args) => {
    if (args[0] !== OWN_CWD) throw new NotOnLinux("`truncate` from an open directory")
    return call.sys(Sys.TRUNCATE, path(args, 1, call), args[3]!)
  },
  waitid,
  signal,
  signal_mask: signalMask,
  tty_ioctl: ioctl,
  tty_openpt: (call, [flags, out]) => {
    call.needs(out!, WORD_BYTES)
    call.word(out!, openMaster(call, flags!))
    return 0
  },
  tty_open_peer: (call, [fd, flags, out]) => {
    call.needs(out!, WORD_BYTES)
    call.word(out!, call.sys(Sys.IOCTL, fd!, Ioctl.TIOCGPTPEER, ptyFlags(flags!)))
    return 0
  },
}
const statIn = (call: Call, make: (at: number) => number): DataView =>
  new DataView(call.told(Stat.BYTES, make).buffer)
const statOf = (call: Call, fd: number): DataView =>
  statIn(call, (at) => call.sys(Sys.FSTAT, fd, at))
function statAt(call: Call, args: Args): DataView {
  const flags = args[1]! & FOLLOW ? 0 : At.NOFOLLOW
  return statIn(call, (at) =>
    call.sys(Sys.FSTATAT, dirOf(args[0]!), path(args, 2, call), at, flags),
  )
}

/** Makes the import `name`. Whatever a terminal does with it is over then. */
export function makeOnLinux(call: Call, name: string, args: readonly (number | bigint)[]): Answer {
  const made = CALLS[name]
  if (!made) throw new NotOnLinux(`\`${name}\``)
  const longs = args.filter((arg) => typeof arg === "bigint")
  try {
    return made(call, args.map(Number), longs)
  } catch (error) {
    if (error instanceof Unanswered) return error.answer
    if (!(error instanceof Failed)) throw error
    return failureOf(importOf(name).full, error.errno)
  } finally {
    nap(TERMINAL_MS)
  }
}
