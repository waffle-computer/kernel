/**
 * Calls with something that can't be right: an address outside the memory, an option or a clock that nobody knows, a descriptor that
 * nobody has open. Rust says so itself, and says the same as TypeScript. But a call that waits has its file already, whatever
 * becomes of the descriptor. In a process of its own:
 * `LAB_CORE=rust bun packages/waffle/tests/kernel/core/wrong-calls.ts [CASE...]`.
 */
import { MOST_PIECES } from "../../../kernel/abi/guest.ts"
import { Sub } from "../../../kernel/abi/poll-wire.ts"
import {
  ENOSYS,
  ENOTSUP,
  FdFlag,
  Open,
  RIGHT_WRITE,
  Signal,
  SignalMode,
} from "../../../kernel/abi/wire.ts"
import { DupFlag, Device } from "../../../kernel/abi/file-calls.ts"
import { Ioctl, PtyFlag } from "../../../kernel/tables/termios.ts"
import { Hand } from "../../../../../lab/combined/core/cases.ts"
import { Errno, F } from "../../../kernel/tables/layout.ts"
import { Errno as StoreErrno } from "../../../kernel/tables/files.ts"
import { AT_CWD, stopClock } from "../world.ts"
import { FIFO, makeFifo } from "./added.ts"
import { Core, coreNamed } from "./builds.ts"
import { CheckedCore, type Tally } from "./checked.ts"
import { eventsOf } from "./eventful.ts"
import { EventProgram } from "./eventful-program.ts"
import { coreFile } from "./files.ts"
import { type Cases, type Findings, isInRust, onWaits, runCases } from "./findings.ts"
import { ANSWERS, BUFFER, FS, OUT, PATH, PROC, QUESTIONS, SECOND_PATH, WASI } from "./program.ts"
import { openAs, Rights } from "./programs.ts"
import { putText } from "./put-text.ts"
import { secondThread } from "./relatives.ts"
import { chooseCore } from "./version.ts"
import "./with-terminals.ts"

const chosen = coreNamed(process.env.LAB_CORE)
/** No program here has that much memory. */
const OUTSIDE = 0xffff_fff0 | 0
/** Where a record is that says 0 everywhere. */
const ZEROS = 2048
const NOTHING_OPEN = 77
const NOTHING = -1
const PIPE_BYTES = 65536
/** No open makes a directory, so these two together are wrong whatever the path is. */
const MAKES_FOLDER = Open.CREAT | Open.DIRECTORY
/** How long the record of `path_filestat_ext` is. */
const FILE_FACTS = 96
const LONGEST_PATH = 4095
const { BADF, FAULT, INVAL, IO, ISDIR, NOENT, NOSPC, SPIPE, SRCH } = Errno
const { NAMETOOLONG } = StoreErrno
/** As in `prlimit` for the caller itself, and `RLIMIT_NOFILE`. */
const [OWN, OPEN_FILES] = [0, 7] as const
const [ADD, SET_MASK, UNKNOWN] = [1, 2, 99] as const
/** A process that isn't there, flags that no pipe has, and `IN_MODIFY`. */
const [NOBODY, UNKNOWN_FLAGS, CHANGES] = [999, 12345, 2] as const
const [REALTIME, MONOTONIC, PROCESS_TIME] = [0, 1, 2] as const
/** Behind the last one that a mask has a bit for, and one that the tables have no room for. */
const [NO_SIGNAL, REAL_TIME] = [Signal.MAX + 1, 40] as const
const FOR_EVER = -1n
/** The program gets -1 from a futex and traps, as the instruction would. */
const TRAPS = 1
/** `waitid` for any child, without waiting. */
const [ANY, EXITED, NOHANG] = [0, 4, 1] as const

type Module = typeof WASI | typeof PROC | typeof FS
interface Wrong {
  readonly module: Module
  readonly name: string
  readonly args: readonly (number | bigint)[]
  readonly errno: number
  /** Rust answers as Linux does. TypeScript takes 0 for an address like any other, and a missing file for one without a size. */
  readonly isOnlyInRust?: boolean
  /** What TypeScript says where it looks at something else first. */
  readonly inTypeScript?: number
}
/** A small kernel whose programs can make the calls for events too. */
function eventful(): Hand {
  const h = new Hand(false)
  eventsOf(h.world)
  return h
}
/** The descriptors that the calls get. */
interface Opened {
  readonly file: number
  readonly folder: number
  readonly epoll: number
  readonly timer: number
}

/** Its calls are made as they stand here. */
class Caller extends EventProgram {
  make({ module, name, args }: Wrong): number | undefined {
    const result = this.call(module, name, ...args)
    // Preview 1 returns an errno, and Waffle's own calls for processes one below zero.
    return module === PROC && result !== undefined ? 0 - result : result
  }
  /** The two that `pipe` has made: where it is read, and where it is written. */
  get ends(): readonly [from: number, to: number] {
    const { view } = this
    return [view.getUint32(OUT, true), view.getUint32(OUT + 4, true)]
  }
  /** Opens a file for writing alone. */
  openToWrite(path: string): number {
    const errno = this.open(path, RIGHT_WRITE)
    if (errno !== 0) throw new Error(`${path} doesn't open: ${errno}`)
    return this.opened!
  }
  /** What a call needs that is right. */
  prepare(): Opened {
    const { h } = this
    h.world.root.mkdir("/open/folder")
    const file = h.open("/open/file", { flags: Open.CREAT, write: true })
    const folder = h.open("/open/folder")
    if (file < 0 || folder < 0) throw new Error(`no file or folder: ${file}, ${folder}`)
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
    args: [AT_CWD, 0, PATH, PATH_BYTES, OUTSIDE, FILE_FACTS],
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
  { module: WASI, name: "fd_read", args: [file, OUTSIDE, 1, OUT], errno: FAULT },
  { module: WASI, name: "fd_read", args: [file, ZEROS, 1, OUTSIDE], errno: FAULT },
  { module: WASI, name: "fd_read", args: [file, ZEROS, MOST_PIECES + 1, OUT], errno: INVAL },
  { module: WASI, name: "fd_write", args: [file, OUTSIDE, 1, OUT], errno: FAULT },
  { module: WASI, name: "fd_write", args: [file, ZEROS, 1, OUTSIDE], errno: FAULT },
  { module: WASI, name: "fd_write", args: [file, ZEROS, MOST_PIECES + 1, OUT], errno: INVAL },
  { module: WASI, name: "fd_pread", args: [file, ZEROS, 1, -1n, OUT], errno: INVAL },
  { module: WASI, name: "fd_pread", args: [file, OUTSIDE, 1, 0n, OUT], errno: FAULT },
  { module: WASI, name: "fd_pwrite", args: [file, ZEROS, 1, -1n, OUT], errno: INVAL },
  { module: WASI, name: "fd_pwrite", args: [file, OUTSIDE, 1, 0n, OUT], errno: FAULT },
  // A list of no pieces may be anywhere, as on Linux.
  { module: WASI, name: "fd_read", args: [file, OUTSIDE, 0, OUT], errno: 0 },
  { module: WASI, name: "fd_write", args: [file, OUTSIDE, 0, OUT], errno: 0 },
  { module: WASI, name: "fd_pread", args: [file, OUTSIDE, 0, 0n, OUT], errno: 0 },
  { module: WASI, name: "fd_pwrite", args: [file, OUTSIDE, 0, 0n, OUT], errno: 0 },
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
  {
    module: PROC,
    name: "epoll_ctl",
    args: [epoll, ADD, timer, 0],
    errno: FAULT,
    isOnlyInRust: true,
  },
  { module: PROC, name: "epoll_pwait", args: [epoll, ZEROS, 0, 0n, 0, OUT], errno: INVAL },
  { module: PROC, name: "epoll_pwait", args: [epoll, OUTSIDE, 4, 0n, 0, OUT], errno: FAULT },
  { module: PROC, name: "epoll_pwait", args: [epoll, ZEROS, 4, 0n, 0, OUTSIDE], errno: FAULT },
  { module: PROC, name: "epoll_pwait", args: [epoll, ZEROS, 4, 0n, OUTSIDE, OUT], errno: FAULT },
  { module: WASI, name: "poll_oneoff", args: [ZEROS, ANSWERS, 0, OUT], errno: INVAL },
  { module: WASI, name: "poll_oneoff", args: [ZEROS, ANSWERS, MOST_PIECES + 1, OUT], errno: INVAL },
  { module: WASI, name: "poll_oneoff", args: [OUTSIDE, ANSWERS, 1, OUT], errno: FAULT },
  { module: WASI, name: "poll_oneoff", args: [ZEROS, OUTSIDE, 1, OUT], errno: FAULT },
  { module: WASI, name: "poll_oneoff", args: [ZEROS, ANSWERS, 1, OUTSIDE], errno: FAULT },
  { module: PROC, name: "ppoll", args: [ZEROS, ANSWERS, 0, OUT, 0], errno: INVAL },
  { module: PROC, name: "ppoll", args: [ZEROS, ANSWERS, 1, OUT, OUTSIDE], errno: FAULT },
  { module: PROC, name: "timerfd_settime", args: [timer, 0, OUTSIDE, 0], errno: FAULT },
  { module: PROC, name: "timerfd_settime", args: [timer, 0, ZEROS, OUTSIDE], errno: FAULT },
  {
    module: PROC,
    name: "timerfd_settime",
    args: [timer, 0, 0, 0],
    errno: FAULT,
    isOnlyInRust: true,
  },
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
  { module: PROC, name: "signal", args: [NO_SIGNAL, SignalMode.DEFAULT], errno: INVAL },
  { module: PROC, name: "signal", args: [Signal.HUP, UNKNOWN], errno: INVAL },
  { module: PROC, name: "signal", args: [REAL_TIME, SignalMode.HANDLE], errno: 0 },
  { module: PROC, name: "signal", args: [REAL_TIME, SignalMode.QUERY], errno: 0 },
  { module: PROC, name: "signal", args: [REAL_TIME, SignalMode.RAISE], errno: ENOSYS },
  { module: PROC, name: "signal", args: [REAL_TIME, UNKNOWN], errno: INVAL },
  { module: PROC, name: "signal", args: [NO_SIGNAL, SignalMode.ABORT], errno: INVAL },
  { module: PROC, name: "thread_id_of", args: [0], errno: INVAL },
  { module: PROC, name: "thread_kill", args: [0, Signal.HUP], errno: INVAL },
  { module: PROC, name: "thread_kill", args: [1, NO_SIGNAL], errno: INVAL },
  { module: PROC, name: "thread_kill", args: [1, REAL_TIME], errno: INVAL },
  { module: PROC, name: "__waffle_wait32", args: [2, 0, FOR_EVER, 0], errno: TRAPS },
  { module: PROC, name: "__waffle_wait64", args: [4, 0n, FOR_EVER, 0], errno: TRAPS },
  { module: PROC, name: "__waffle_wait32", args: [OUTSIDE, 0, FOR_EVER, 0], errno: TRAPS },
  { module: PROC, name: "__waffle_wait32", args: [OUTSIDE, 0, FOR_EVER, 16], errno: TRAPS },
]

/**
 * Two mistakes in one call, and which one it hears of. In all but the first two and the last, Rust says what Linux does. The last is about
 * the place for the descriptor, which `open` has only here.
 */
const twoMistakes = (): readonly Wrong[] => [
  {
    module: FS,
    name: "inotify_add_watch",
    args: [NOTHING_OPEN, OUTSIDE, 4, CHANGES],
    errno: -FAULT,
    inTypeScript: -BADF,
  },
  {
    module: WASI,
    name: "fd_tell",
    args: [NOTHING_OPEN, OUTSIDE],
    errno: FAULT,
    inTypeScript: BADF,
  },
  {
    module: PROC,
    name: "timerfd_settime",
    args: [NOTHING_OPEN, 0, OUTSIDE, 0],
    errno: FAULT,
    inTypeScript: BADF,
  },
  {
    module: PROC,
    name: "prlimit",
    args: [NOBODY, OPEN_FILES, OUTSIDE, 0],
    errno: FAULT,
    inTypeScript: SRCH,
  },
  {
    module: PROC,
    name: "prlimit",
    args: [OWN, UNKNOWN, OUTSIDE, 0],
    errno: FAULT,
    inTypeScript: INVAL,
  },
  {
    module: PROC,
    name: "pipe2",
    args: [OUTSIDE, UNKNOWN_FLAGS],
    errno: INVAL,
    inTypeScript: FAULT,
  },
  {
    module: FS,
    name: "path_open_mode",
    args: [AT_CWD, 0, OUTSIDE, 4, MAKES_FOLDER, 2n, 0n, 0, 0, OUT],
    errno: INVAL,
    inTypeScript: FAULT,
  },
  {
    module: FS,
    name: "path_open_mode",
    args: [AT_CWD, 0, PATH, PATH_BYTES, MAKES_FOLDER, 2n, 0n, 0, 0, OUTSIDE],
    errno: FAULT,
  },
]

/** How many calls have gone on to TypeScript so far. */
const missed = (tally: Tally | undefined): number =>
  Object.values(tally?.calls ?? {}).reduce((sum, call) => sum + call.missed, 0)

function tryAll(f: Findings, list: (opened: Opened) => readonly Wrong[]): void {
  const h = eventful()
  const caller = new Caller(h)
  const { core } = h.world.kernel
  const tally = core instanceof CheckedCore ? core.tally : undefined
  for (const wrong of list(caller.prepare())) {
    if (wrong.isOnlyInRust && chosen === Core.TYPESCRIPT) continue
    const { name, args, inTypeScript = wrong.errno } = wrong
    const errno = chosen === Core.TYPESCRIPT ? inTypeScript : wrong.errno
    const before = missed(tally)
    const what = `${name}(${args.join(", ")})`
    f.equal(what, caller.make(wrong), errno)
    f.equal(`${what} in TypeScript`, missed(tally) - before, 0)
  }
  f.isWhole(h)
}
/** A question of a kind that nobody knows has its answer, and so has one about such a clock. Then nobody waits for the others. */
function unknownQuestions(f: Findings): void {
  const [KIND, CLOCK, TIME] = [8, 16, 24] as const
  const AN_HOUR = 3_600_000_000_000n
  const h = eventful()
  const caller = new Caller(h)
  const { view } = caller
  const ask = (index: number, name: bigint, kind: number, clock: number): void => {
    const at = QUESTIONS + index * Sub.BYTES
    view.setBigUint64(at, name, true)
    view.setUint8(at + KIND, kind)
    view.setUint32(at + CLOCK, clock, true)
    view.setBigUint64(at + TIME, AN_HOUR, true)
  }
  ask(0, 5n, UNKNOWN, 0)
  ask(1, 6n, Sub.CLOCK, MONOTONIC)
  ask(2, 7n, Sub.CLOCK, UNKNOWN)
  f.equal("a poll", caller.make(asks(3)), 0)
  f.equal("how many it answers", caller.moved, 2)
  const told = [0, 1].map((index) => {
    const at = ANSWERS + index * Sub.EVENT_BYTES
    return `${view.getBigUint64(at, true)}: ${view.getUint16(at + KIND, true)}`
  })
  f.equal("what it says", told.join(", "), `5: ${INVAL}, 7: ${INVAL}`)
  isInRust(f, h, "poll_oneoff")
  f.isWhole(h)
}
const asks = (count: number): Wrong => ({
  module: WASI,
  name: "poll_oneoff",
  args: [QUESTIONS, ANSWERS, count, OUT],
  errno: 0,
})
/**
 * Linux looks at all addresses of a list before it moves anything. TypeScript moves what comes before the wrong one. Of a list for
 * nobody Linux says that nobody is there, and so does TypeScript.
 */
function wrongPiece(f: Findings): void {
  if (chosen === Core.TYPESCRIPT) return
  const h = eventful()
  const caller = new Caller(h)
  const { file } = caller.prepare()
  caller.list([BUFFER, 4], [OUTSIDE, 4])
  f.equal("write", caller.write(file), FAULT)
  f.equal("write at a place", caller.writeAt(file, 0), FAULT)
  f.equal("the size of the file", h.look("/open/file").size, 0)
  f.equal("write to nobody", caller.write(NOTHING_OPEN), FAULT)
  f.equal("read from nobody", caller.read(NOTHING_OPEN), FAULT)
  isInRust(f, h, "fd_read", "fd_write", "fd_pwrite")
  f.isWhole(h)
}
/** More than one step of a write takes. */
const LONG = 150_000
const EVENT_BYTES = 8

function readsAndWrites(f: Findings): void {
  const h = eventful()
  const caller = new Caller(h)
  const { core } = h.world.kernel
  const tally = core instanceof CheckedCore ? core.tally : undefined
  const { folder } = caller.prepare()
  const written = caller.openToWrite("/open/file")
  const read = h.open("/open/file")
  h.world.root.device("/dev/full", Device.FULL)
  const nothing = caller.openToWrite("/dev/null")
  const full = caller.openToWrite("/dev/full")
  f.equal("a pipe", caller.pipe(), 0)
  const [from, to] = caller.ends
  const event = caller.eventfd(0)!
  const before = missed(tally)
  caller.list([BUFFER, 4])
  f.equal("read what is open for writing", caller.read(written), BADF)
  f.equal("read it at a place", caller.readAt(written, 0), BADF)
  f.equal("read a directory", caller.read(folder), ISDIR)
  f.equal("write a directory", caller.write(folder), BADF)
  f.equal("write what is open for reading", caller.write(read), BADF)
  f.equal("write it at a place", caller.writeAt(read, 0), BADF)
  f.equal("read the end of a pipe for writing", caller.read(to), BADF)
  f.equal("write the end for reading", caller.write(from), BADF)
  f.equal("read a pipe at a place", caller.readAt(from, 0), SPIPE)
  f.equal("write a pipe at a place", caller.writeAt(to, 0), SPIPE)
  // TypeScript still checks access first. Linux checks whether a pipe has positions first.
  const wrongEnd = chosen === Core.TYPESCRIPT ? BADF : SPIPE
  f.equal("pread the write end", caller.readAt(to, 0), wrongEnd)
  f.equal("pwrite the read end", caller.writeAt(from, 0), wrongEnd)
  secondThread(h)
  f.equal("pread the write end with a sibling", caller.readAt(to, 0), wrongEnd)
  f.equal("pwrite the read end with a sibling", caller.writeAt(from, 0), wrongEnd)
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
/** While a device takes very much, another thread puts a file where it was. The rest must not go there. */
function deviceOrFile(f: Findings): void {
  const h = eventful()
  const { calls } = h.world
  const [caller, other] = [new Caller(h), new Caller(h)]
  other.by = secondThread(h)
  caller.prepare()
  const nothing = caller.openToWrite("/dev/null")
  const file = h.open("/open/file", { write: true })
  let turns = 0
  calls.tick = () => {
    if (turns++ === 0) other.dup(file, nothing, DupFlag.EXACT)
    return 0
  }
  caller.budget.value = 2
  caller.list([BUFFER, LONG])
  f.equal("write", caller.write(nothing), 0)
  f.equal("how much that was", caller.moved, LONG)
  calls.tick = () => 0
  f.equal("the size of the other file", h.look("/open/file").size, 0)
  isInRust(f, h, "fd_write")
  f.isWhole(h)
}
/** A terminal that is open for one of the two alone, and a write of no bytes, which asks whether anybody is there. */
function terminals(f: Findings): void {
  const h = eventful()
  const caller = new Caller(h)
  const [, written] = caller.terminal(PtyFlag.NOCTTY | PtyFlag.WRONLY)
  const [other, read] = caller.terminal(PtyFlag.NOCTTY | PtyFlag.RDONLY)
  caller.list([BUFFER, 4])
  f.equal("read what is open for writing", caller.read(written), BADF)
  f.equal("write what is open for reading", caller.write(read), BADF)
  caller.list([BUFFER, 0])
  f.equal("write nothing", caller.write(written), 0)
  f.equal("write nothing to what is open for reading", caller.write(read), BADF)
  f.equal("write nothing at a place", caller.writeAt(written, 0), SPIPE)
  const [master, both] = caller.terminal(PtyFlag.NOCTTY)
  f.equal("write nothing to both", caller.write(both), 0)
  f.equal("close the other side", caller.close(master), 0)
  f.equal("write nothing to nobody", caller.write(both), IO)
  caller.list([BUFFER, 0], [BUFFER, 0])
  f.equal("a list of nothing", caller.write(both), 0)
  f.equal("the other side is still there", caller.close(other), 0)
  isInRust(f, h, "fd_read", "fd_write", "fd_pwrite")
  f.isWhole(h)
}
/** The rest of the calls that look for an open file first. */
const atNothing = (): readonly Wrong[] => [
  {
    module: WASI,
    name: "fd_filestat_set_size",
    args: [NOTHING_OPEN, 4n],
    errno: BADF,
    isOnlyInRust: true,
  },
  { module: PROC, name: "epoll_pwait", args: [NOTHING_OPEN, ZEROS, 4, 0n, 0, OUT], errno: BADF },
  { module: PROC, name: "timerfd_settime", args: [NOTHING_OPEN, 0, ZEROS, 0], errno: BADF },
  { module: PROC, name: "tty_ioctl", args: [NOTHING_OPEN, Ioctl.TCGETS, OUT], errno: BADF },
]
function movesAtNothing(f: Findings): void {
  tryAll(f, atNothing)
  const h = eventful()
  const caller = new Caller(h)
  const { core } = h.world.kernel
  const tally = core instanceof CheckedCore ? core.tally : undefined
  for (const bytes of [0, 4, LONG]) {
    caller.list([BUFFER, bytes])
    f.equal(`read ${bytes} bytes`, caller.read(NOTHING_OPEN), BADF)
    f.equal(`read ${bytes} bytes at a place`, caller.readAt(NOTHING_OPEN, 0), BADF)
    f.equal(`write ${bytes} bytes`, caller.write(NOTHING_OPEN), BADF)
    f.equal(`write ${bytes} bytes at a place`, caller.writeAt(NOTHING_OPEN, 0), BADF)
  }
  f.equal("calls in TypeScript", missed(tally), 0)
  f.isWhole(h)
}
/** What another thread puts where the descriptor of a call was that waits. */
const leaving: Readonly<Record<string, (other: Caller) => number>> = {
  "is closed": () => NOTHING,
  "stands for another file": (other) => other.eventfd(0)!,
}
/** Linux looks for the open file once, when the call begins, and the call goes on with that. */
function leftMeanwhile(f: Findings, what: string): void {
  const h = eventful()
  const { kernel } = h.world
  const [caller, other] = [new Caller(h), new Caller(h)]
  other.by = secondThread(h)
  const leave = (fd: number): void => {
    f.equal(`close ${fd}`, other.close(fd), 0)
    const now = leaving[what]!(other)
    if (now !== NOTHING) f.equal(`another file at ${fd}`, now, fd)
  }
  const event = caller.eventfd(0)!
  const epoll = caller.epoll()!
  f.equal("watch the number", caller.watch(epoll, event), 0)
  const file = kernel.file(h.task.home, epoll)
  onWaits(caller, () => {
    leave(epoll)
    f.equal("add to the number", other.add(event, 1n), 0)
  })
  f.equal(`an epoll whose descriptor ${what}`, caller.wait(epoll, -1), 0)
  f.equal("what it tells", caller.told, `${event} in`)
  f.equal("the epoll is closed afterwards", kernel.fileWord(file, F.Kind), 0)

  caller.pipe()
  const [from, to] = caller.ends
  onWaits(caller, () => {
    leave(from)
    f.equal("write", other.writeText(to, "hello"), 0)
  })
  f.equal(`a read whose descriptor ${what}`, caller.readText(from), "hello")

  caller.pipe()
  const [out, into] = caller.ends
  caller.list([BUFFER, PIPE_BYTES])
  f.equal("fill the pipe", caller.write(into), 0)
  onWaits(caller, () => {
    leave(into)
    other.list([BUFFER, PIPE_BYTES])
    f.equal("empty the pipe", other.read(out), 0)
  })
  f.equal(`a write whose descriptor ${what}`, caller.writeText(into, "hello"), 0)
  f.equal("what it wrote", other.readText(out), "hello")
  isInRust(f, h, "fd_read", "fd_write", "epoll_pwait")
  f.isWhole(h)
}
const cases: Cases = {
  "wrong calls for files": (f) => tryAll(f, inFiles),
  "wrong calls for processes": (f) => tryAll(f, inProcesses),
  "reads and writes of what isn't open for that": readsAndWrites,
  "a named FIFO has no positions even at the wrong end"(f) {
    const h = eventful()
    makeFifo(h.world)
    const reader = openAs(h, FIFO, Rights.READ, FdFlag.NONBLOCK)
    const writer = openAs(h, FIFO, Rights.WRITE, FdFlag.NONBLOCK)
    f.isTrue("both ends opened", reader >= 0 && writer >= 0)
    const caller = new Caller(h)
    // TypeScript checks access before asking whether the file has positions.
    const wrongEnd = chosen === Core.TYPESCRIPT ? BADF : SPIPE
    for (const length of [0, 1]) {
      caller.list([BUFFER, length])
      f.equal("ordinary read", caller.read(writer), BADF)
      f.equal("ordinary write", caller.write(reader), BADF)
      f.equal("pread the writer", caller.readAt(writer, 0), wrongEnd)
      f.equal("pwrite the reader", caller.writeAt(reader, 0), wrongEnd)
    }
    secondThread(h)
    f.equal("pread the writer with a sibling", caller.readAt(writer, 0), wrongEnd)
    f.equal("pwrite the reader with a sibling", caller.writeAt(reader, 0), wrongEnd)
    isInRust(f, h, "fd_pread", "fd_pwrite")
    f.isWhole(h)
  },
  "terminals that aren't open for that, and a write of nothing to one": terminals,
  "calls for a descriptor that nobody has open": movesAtNothing,
  "questions of a poll that nobody knows": unknownQuestions,
  "a list with a wrong piece in the middle": wrongPiece,
  "two mistakes in one call": (f) => tryAll(f, twoMistakes),
  "a long write to a device, and another file at its descriptor": deviceOrFile,
  "a call that waits, and whose descriptor is closed": (f) => leftMeanwhile(f, "is closed"),
  "a call that waits, and whose descriptor stands for another file": (f) =>
    leftMeanwhile(f, "stands for another file"),
}

stopClock()
await chooseCore(chosen, coreFile)
await runCases(cases, () => false)
