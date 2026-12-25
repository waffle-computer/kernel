/**
 * Calls with something that can't be right: an address outside the memory, an option or a clock that nobody knows. Rust says so
 * itself, and says the same as TypeScript. In a process of its own:
 * `LAB_CORE=rust bun packages/waffle/tests/kernel/core/wrong-calls.ts [CASE...]`.
 */
import { ENOTSUP, Open, RIGHT_WRITE } from "../../../kernel/abi/wire.ts"
import { Hand } from "../../../../../lab/combined/core/cases.ts"
import { Errno, StoreErrno } from "../core.ts"
import { AT_CWD, stopClock } from "../world.ts"
import { Core, coreNamed } from "./builds.ts"
import { CheckedCore, type Tally } from "./checked.ts"
import { coreFile } from "./files.ts"
import { type Cases, type Findings, runCases } from "./findings.ts"
import { BUFFER, FS, OUT, PATH, PROC, Program, SECOND_PATH, WASI } from "./program.ts"
import { putText } from "./put-text.ts"
import { chooseCore } from "./version.ts"

const chosen = coreNamed(process.env.LAB_CORE)
/** No program here has that much memory. */
const OUTSIDE = 0xffff_fff0 | 0
/** Where a record is that says 0 everywhere. */
const ZEROS = 2048
const NOTHING_OPEN = 77
const LONGEST_PATH = 4095
const { BADF, FAULT, INVAL, NOENT, NOSPC, SPIPE } = Errno
const { NAMETOOLONG } = StoreErrno
/** As in `prlimit` for the caller itself, and `RLIMIT_NOFILE`. */
const [OWN, OPEN_FILES] = [0, 7] as const
const [ADD, SET_MASK, UNKNOWN] = [1, 2, 99] as const
const [REALTIME, MONOTONIC, PROCESS_TIME] = [0, 1, 2] as const
/** `waitid` for any child, without waiting. */
const [ANY, EXITED, NOHANG] = [0, 4, 1] as const

type Module = typeof WASI | typeof PROC | typeof FS
interface Wrong {
  readonly module: Module
  readonly name: string
  readonly args: readonly (number | bigint)[]
  readonly errno: number
  /** TypeScript takes 0 for an address like any other. Linux doesn't. */
  readonly isNull?: boolean
}
/** The descriptors that the calls get. */
interface Opened {
  readonly file: number
  readonly folder: number
  readonly epoll: number
  readonly timer: number
}

/** Its calls are made as they stand here. */
class Caller extends Program {
  make({ module, name, args }: Wrong): number | undefined {
    const result = this.call(module, name, ...args)
    // Preview 1 returns an errno, and Waffle's own calls for processes one below zero.
    return module === PROC && result !== undefined ? 0 - result : result
  }
  /** A new `eventfd`. */
  event(): number {
    return this.call(PROC, "eventfd", 0, 0)!
  }
  /** Opens a file for writing alone. */
  openToWrite(path: string): number {
    this.open(path, RIGHT_WRITE)
    return this.opened!
  }
  /** What a call needs that is right. */
  prepare(): Opened {
    const { h } = this
    h.world.files.makeDirs("/open/folder")
    const file = h.open("/open/file", { flags: Open.CREAT, write: true })
    const folder = h.open("/open/folder")
    putText(this.bytes, PATH, "/open/file")
    putText(this.bytes, SECOND_PATH, "/open/other")
    const epoll = this.call(PROC, "epoll_create1", 0)!
    const timer = this.call(PROC, "timerfd_create", MONOTONIC, 0)!
    return { file, folder, epoll, timer }
  }
}
const [PATH_BYTES, SECOND_BYTES] = ["/open/file".length, "/open/other".length] as const

const inFiles = ({ file, folder }: Opened): readonly Wrong[] => [
  { module: WASI, name: "path_filestat_get", args: [AT_CWD, 0, OUTSIDE, 4, OUT], errno: FAULT },
  {
    module: WASI,
    name: "path_filestat_get",
    args: [AT_CWD, 0, PATH, PATH_BYTES, OUTSIDE],
    errno: FAULT,
  },
  {
    module: WASI,
    name: "path_filestat_get",
    args: [AT_CWD, 0, PATH, LONGEST_PATH + 1, OUT],
    errno: NAMETOOLONG,
  },
  { module: WASI, name: "path_filestat_get", args: [AT_CWD, 0, PATH, 0, OUT], errno: NOENT },
  { module: WASI, name: "fd_filestat_get", args: [file, OUTSIDE], errno: FAULT },
  {
    module: FS,
    name: "path_filestat_ext",
    args: [AT_CWD, 0, PATH, PATH_BYTES, OUTSIDE, 80],
    errno: FAULT,
  },
  {
    module: FS,
    name: "path_filestat_ext",
    args: [AT_CWD, 0, PATH, PATH_BYTES, OUT, 8],
    errno: INVAL,
  },
  { module: WASI, name: "fd_fdstat_get", args: [file, OUTSIDE], errno: FAULT },
  { module: WASI, name: "fd_fdstat_get", args: [NOTHING_OPEN, OUTSIDE], errno: BADF },
  { module: FS, name: "umask", args: [0, OUTSIDE], errno: FAULT },
  { module: WASI, name: "fd_seek", args: [file, 0n, 0, OUTSIDE], errno: FAULT },
  { module: WASI, name: "fd_tell", args: [file, OUTSIDE], errno: FAULT },
  { module: FS, name: "path_truncate", args: [AT_CWD, OUTSIDE, 4, 0n], errno: FAULT },
  { module: WASI, name: "fd_readdir", args: [folder, OUTSIDE, 64, 0n, OUT], errno: FAULT },
  { module: WASI, name: "fd_readdir", args: [folder, ZEROS, 64, 0n, OUTSIDE], errno: FAULT },
  { module: WASI, name: "path_readlink", args: [AT_CWD, OUTSIDE, 4, ZEROS, 64, OUT], errno: FAULT },
  {
    module: WASI,
    name: "path_rename",
    args: [AT_CWD, OUTSIDE, 4, AT_CWD, SECOND_PATH, SECOND_BYTES],
    errno: FAULT,
  },
  {
    module: WASI,
    name: "path_rename",
    args: [AT_CWD, PATH, PATH_BYTES, AT_CWD, OUTSIDE, 4],
    errno: FAULT,
  },
  {
    module: WASI,
    name: "path_link",
    args: [AT_CWD, 0, PATH, PATH_BYTES, AT_CWD, SECOND_PATH, LONGEST_PATH + 1],
    errno: NAMETOOLONG,
  },
  {
    module: FS,
    name: "path_open_mode",
    args: [AT_CWD, 0, OUTSIDE, 4, 0, 2n, 0n, 0, 0, OUT],
    errno: FAULT,
  },
  {
    module: FS,
    name: "path_open_mode",
    args: [AT_CWD, 0, PATH, PATH_BYTES, 0, 2n, 0n, 0, 0, OUTSIDE],
    errno: FAULT,
  },
  { module: WASI, name: "path_unlink_file", args: [AT_CWD, OUTSIDE, 4], errno: FAULT },
  {
    module: WASI,
    name: "path_unlink_file",
    args: [AT_CWD, PATH, LONGEST_PATH + 1],
    errno: NAMETOOLONG,
  },
]
const inProcesses = ({ epoll, timer, file }: Opened): readonly Wrong[] => [
  { module: PROC, name: "pipe2", args: [OUTSIDE, 0], errno: FAULT },
  { module: PROC, name: "waitid", args: [ANY, 0, EXITED | NOHANG, OUTSIDE], errno: FAULT },
  { module: PROC, name: "waitid", args: [ANY, 0, NOHANG, OUT], errno: INVAL },
  { module: PROC, name: "prlimit", args: [OWN, OPEN_FILES, OUTSIDE, 0], errno: FAULT },
  { module: PROC, name: "prlimit", args: [OWN, OPEN_FILES, 0, OUTSIDE], errno: FAULT },
  {
    module: PROC,
    name: "clock_nanosleep",
    args: [PROCESS_TIME, 0, ZEROS, 0],
    errno: ENOTSUP,
  },
  { module: PROC, name: "clock_nanosleep", args: [UNKNOWN, 0, ZEROS, 0], errno: INVAL },
  { module: PROC, name: "clock_nanosleep", args: [REALTIME, 0, OUTSIDE, 0], errno: FAULT },
  { module: PROC, name: "epoll_ctl", args: [epoll, ADD, file, OUTSIDE], errno: FAULT },
  { module: PROC, name: "epoll_ctl", args: [epoll, ADD, timer, 0], errno: FAULT, isNull: true },
  { module: PROC, name: "epoll_pwait", args: [epoll, ZEROS, 0, 0n, 0, OUT], errno: INVAL },
  { module: PROC, name: "epoll_pwait", args: [epoll, OUTSIDE, 4, 0n, 0, OUT], errno: FAULT },
  { module: PROC, name: "epoll_pwait", args: [epoll, ZEROS, 4, 0n, 0, OUTSIDE], errno: FAULT },
  { module: PROC, name: "timerfd_settime", args: [timer, 0, OUTSIDE, 0], errno: FAULT },
  { module: PROC, name: "timerfd_settime", args: [timer, 0, ZEROS, OUTSIDE], errno: FAULT },
  { module: PROC, name: "timerfd_settime", args: [timer, 0, 0, 0], errno: FAULT, isNull: true },
  { module: PROC, name: "timerfd_gettime", args: [timer, OUTSIDE], errno: FAULT },
  { module: PROC, name: "timerfd_gettime", args: [NOTHING_OPEN, OUTSIDE], errno: BADF },
  { module: PROC, name: "signalfd", args: [-1, OUTSIDE, 0], errno: FAULT },
  { module: PROC, name: "signal_mask", args: [SET_MASK, OUTSIDE, 0], errno: FAULT },
  { module: PROC, name: "signal_mask", args: [SET_MASK, 0, OUTSIDE], errno: FAULT },
  { module: PROC, name: "signal_mask", args: [UNKNOWN, ZEROS, 0], errno: INVAL },
  { module: PROC, name: "sigsuspend", args: [OUTSIDE, 8], errno: FAULT },
  { module: PROC, name: "sigtimedwait", args: [OUTSIDE, OUT, 0, ZEROS], errno: FAULT },
  { module: PROC, name: "sigtimedwait", args: [ZEROS, OUTSIDE, 0, ZEROS], errno: FAULT },
  { module: PROC, name: "sigtimedwait", args: [ZEROS, OUT, OUTSIDE, ZEROS], errno: FAULT },
  { module: PROC, name: "sigtimedwait", args: [ZEROS, OUT, 0, OUTSIDE], errno: FAULT },
]

/** How many calls have gone on to TypeScript so far. */
const missed = (tally: Tally | undefined): number =>
  Object.values(tally?.calls ?? {}).reduce((sum, call) => sum + call.missed, 0)

function tryAll(f: Findings, list: (opened: Opened) => readonly Wrong[]): void {
  const h = new Hand(false)
  const caller = new Caller(h)
  const { core } = h.world.kernel
  const tally = core instanceof CheckedCore ? core.tally : undefined
  for (const wrong of list(caller.prepare())) {
    if (wrong.isNull && chosen === Core.TYPESCRIPT) continue
    const { name, args, errno } = wrong
    const before = missed(tally)
    const what = `${name}(${args.join(", ")})`
    f.equal(what, caller.make(wrong), errno)
    f.equal(`${what} in TypeScript`, missed(tally) - before, 0)
  }
  f.isWhole(h)
}
/** More than one step of a write takes. */
const LONG = 150_000
const EVENT_BYTES = 8

function readsAndWrites(f: Findings): void {
  const h = new Hand(false)
  const caller = new Caller(h)
  const { core } = h.world.kernel
  const tally = core instanceof CheckedCore ? core.tally : undefined
  caller.prepare()
  const written = caller.openToWrite("/open/file")
  const read = h.open("/open/file")
  const nothing = caller.openToWrite("/dev/null")
  const full = caller.openToWrite("/dev/full")
  f.equal("a pipe", caller.pipe(), 0)
  const { view } = caller
  const [from, to] = [view.getUint32(OUT, true), view.getUint32(OUT + 4, true)]
  const event = caller.event()
  const before = missed(tally)
  caller.list([BUFFER, 4])
  f.equal("read what is open for writing", caller.read(written), BADF)
  f.equal("read it at a place", caller.readAt(written, 0), BADF)
  f.equal("write what is open for reading", caller.write(read), BADF)
  f.equal("write it at a place", caller.writeAt(read, 0), BADF)
  f.equal("read the end of a pipe for writing", caller.read(to), BADF)
  f.equal("write the end for reading", caller.write(from), BADF)
  f.equal("read a pipe at a place", caller.readAt(from, 0), SPIPE)
  f.equal("write a pipe at a place", caller.writeAt(to, 0), SPIPE)
  f.equal("write half a number", caller.write(event), INVAL)
  caller.list([BUFFER, EVENT_BYTES / 2], [BUFFER, EVENT_BYTES / 2])
  f.equal("write a number in two pieces", caller.write(event), INVAL)
  caller.list([BUFFER, LONG])
  f.equal("write a lot to /dev/null", caller.write(nothing), 0)
  f.equal("how much that was", caller.moved, LONG)
  f.equal("write a lot to /dev/full", caller.write(full), NOSPC)
  f.equal("calls in TypeScript", missed(tally) - before, 0)
  f.isWhole(h)
}
const cases: Cases = {
  "wrong calls for files": (f) => tryAll(f, inFiles),
  "wrong calls for processes": (f) => tryAll(f, inProcesses),
  "reads and writes of what isn't open for that": readsAndWrites,
}

stopClock()
await chooseCore(chosen, coreFile)
await runCases(cases, () => false)
