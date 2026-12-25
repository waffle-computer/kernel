/**
 * A program behind a lane writes what it likes into its window, and the core in Rust works on a copy of that in the memory with the
 * kernel's tables. So every call gets every kind of address and length here: just before the ends of its room, at them and behind
 * them, and so long that the sum wraps. None may lead out of the room, and no load or store of the module may be left out.
 *
 * Then the limit is taken out of the module, and every call has to be caught. It builds the module for that, with
 * `LAB_CORE=rust bun packages/waffle/tests/kernel/core/lane-room.ts [CASE...]`. Set `CARGO_TARGET_DIR` to share what it compiles.
 */
import { readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import {
  Clock,
  EINTR,
  Open,
  Resource,
  RIGHT_READ,
  RIGHT_WRITE,
  SignalMode,
  WaitId,
  WaitOption,
  Whence,
} from "../../../kernel/abi/wire.ts"
import { FOLLOW, STAT_BYTES } from "../../../kernel/core-ts/combined/core/five.ts"
import { Ctl } from "../../../kernel/core-ts/terminals/kernel/epoll.ts"
import { LockMode } from "../../../kernel/core-ts/terminals/kernel/locks.ts"
import { AREA } from "../../../kernel/core/area.ts"
import { type Imports, offeredBy, type RustCore } from "../../../kernel/core/core.ts"
import { Answer, Step } from "../../../kernel/core/shared-numbers.ts"
import { WINDOW_BYTES } from "../../../kernel/lane/layout.ts"
import { Kind, type Part, SHAPES } from "../../../kernel/lane/shapes.ts"
import { buildPauses, watchLanes } from "../../../scripts/build-kernel.ts"
import { Hand } from "../../../../../lab/combined/core/cases.ts"
import { Change, Errno, FD_PREOPEN, MaskChange, P, PROC_BASE, Ready, Signal } from "../core.ts"
import { AT_CWD } from "../world.ts"
import { Command } from "./added.ts"
import { coreFile } from "./files.ts"
import { type Cases, type Findings, runCases } from "./findings.ts"
import { copyCrates, CRATES, REPOSITORY } from "./planted.ts"
import { makeFarApart } from "./programs.ts"
import { childOf } from "./relatives.ts"
import type { Site } from "./sim.ts"
import { chooseCore } from "./version.ts"

type Args = readonly (number | bigint)[]
type Export = (...args: Args) => number

/** All that an address of 32 bits can name. */
const EVERYTHING = 2 ** 32
const HALF = 2 ** 31
const PAGE = 65536
/** Not at the start of a page, because the tables decide where the room begins. */
const START = PAGE + 64
const PAGES = 5
/** What is in the memory around the room. */
const AROUND = 0xa5
/** Where a call finds what is right about it, far from both ends. */
const [LIST, FIRST, SECOND, THIRD, OUT, NUMBERS, NEXT, INFO, EVENT, BUFFER] = [
  1024, 2048, 3072, 4096, 8192, 10240, 10304, 10368, 10432, 16384,
]
/** Calls with other addresses leave something at the ends of the room. */
const END_BYTES = 1024
/** How the bytes of a path go to the kernel: 64 in registers each time. */
const REGISTERS = 64
const PIECE_BYTES = 8
/** `struct statfs`, `struct sysinfo`, and the first clock of `setitimer`. */
const [STATFS_BYTES, SYSINFO_BYTES, REAL_TIMER] = [88, 64, 0]
const BYTES_OF_COUNT = 4
const PIECE_LENGTH = 4
const [BYTES, MODE] = [100, 0o666]
/** The first piece of a long call, whose first step ends in the second piece. */
const LONG_PIECE = AREA.STAGE_BYTES - 50
/** Parts of that step that end in the second piece too. A long write into a file gets pages for the longer one, and all but the last ten bytes go out. */
const [SHORT, IN_PAGES] = [LONG_PIECE + 10, LONG_PIECE + 20]
const [LONG_FILE, FAR_APART] = ["/open/long", "/open/apart"]
const LONG_BYTES = 3 * AREA.STAGE_BYTES
const RIGHTS = BigInt(RIGHT_READ | RIGHT_WRITE)
const WASI = "wasi_snapshot_preview1"
const [FS, PROC] = ["runtime_fs", "runtime_proc"]
const SENT = 1n << BigInt(Signal.HUP - 1)
const PAIRS: readonly Kind[] = [Kind.Input, Kind.Output, Kind.Partial]
/** Those that have a list of pieces. */
const MOVES = ["fd_read", "fd_write", "fd_pread", "fd_pwrite"].map((name) => `${WASI}.${name}`)
const WRITES = ["fd_write", "fd_pwrite"].map((name) => `${WASI}.${name}`)
const LIST_NAMES = `${WASI}.fd_readdir`
const READ = `${WASI}.fd_read`
/** How a call goes that has two pieces. */
interface Way {
  readonly first: number
  readonly second: number
  /** Whether there are pages for a long write into a file. */
  readonly hasPages?: boolean
  /** A long write is over after one step. */
  readonly isWhole?: boolean
}
const SHORT_WAY: Way = { first: BYTES, second: BYTES }
const EMPTY_FIRST: Way = { first: 0, second: BYTES }
/** As many bytes as an `eventfd` takes, and not together. */
const IN_HALVES: Way = { first: 4, second: 4 }
/** A first piece that is empty, or as long as one step: then the module looks at the second one in another place. */
const LONG_WAYS: readonly Way[] = [
  { first: LONG_PIECE, second: BYTES },
  { first: AREA.STAGE_BYTES, second: BYTES },
  { first: 0, second: AREA.STAGE_BYTES + BYTES },
]
const WAYS: readonly Way[] = [SHORT_WAY, EMPTY_FIRST, IN_HALVES].concat(
  LONG_WAYS,
  LONG_WAYS.map((way) => ({ ...way, hasPages: true })),
  { first: LONG_PIECE, second: BYTES, hasPages: true, isWhole: true },
)
/** As in `crates/kernel/abi/src/lib.rs`. */
const TO_SAVE = 1 << 31
const NOT_HERE = BigInt(Answer.NOT_HERE) << 32n
/** Where a list begins that has some names, and whose next step needs more than the disk can bring. */
const [SOME_NAMES, NO_MORE] = [1001n, 1002n]

const around = (place: number): number[] => [place - 1, place, place + 1]
/** So that something of so many bytes ends just before `end`, at it, and at each of its own bytes behind it. */
const upTo = (end: number, bytes: number): number[] =>
  Array.from({ length: bytes + 3 }, (_, i) => end - bytes - 1 + i)
const allOf = (values: readonly number[]): readonly number[] =>
  Array.from(new Set(values)).filter((value) => value >= 0 && value < EVERYTHING)
/** Addresses for something of so many bytes. In 32 bits, those near `EVERYTHING` are the ones just before the room. */
const addressesFor = (bytes: number): readonly number[] =>
  allOf(
    [0, 1].concat(
      upTo(WINDOW_BYTES, bytes),
      around(HALF),
      around(EVERYTHING - START),
      upTo(EVERYTHING, bytes),
    ),
  )
/** The same for something that may have any length. */
const FEW: readonly number[] = allOf(
  [0, 1].concat(
    [WINDOW_BYTES - REGISTERS, WINDOW_BYTES, HALF, EVERYTHING - START].flatMap(around),
    EVERYTHING - REGISTERS,
    EVERYTHING - 1,
  ),
)
/** How many values of `unit` bytes there may be from `at` on. */
function countsAt(at: number, unit: number): readonly number[] {
  const lengths = [0, 1, HALF, EVERYTHING - 1].concat(
    around(REGISTERS),
    around(AREA.LONGEST_PATH),
    around(WINDOW_BYTES - at),
    around(EVERYTHING - at),
  )
  // A list whose count wraps when it is multiplied.
  const counts = unit === 1 ? [] : around(EVERYTHING / unit)
  return allOf(
    counts.concat(lengths.flatMap((bytes) => [Math.floor(bytes / unit), Math.ceil(bytes / unit)])),
  )
}

/** How a call is made when nothing is wrong with it. */
interface Right {
  readonly args: Args
  /** The same with another answer. */
  readonly other?: Args
  /** What has to be so for it to come to its end. */
  readonly before?: () => void
}
/** Descriptors of what tells its reader something. The first one always does. */
interface Events {
  readonly event: number
  readonly epoll: number
  readonly timer: number
  readonly watcher: number
}
/** What the addresses of a module came to. */
interface Seen {
  /** By the address that a call was given, see `addresses`. */
  readonly strays: ReadonlyMap<string, string>
  /** The loads and stores that no call has reached. */
  readonly unreached: readonly string[]
  /** Each address that a program can give to a call, as the call and what it is there. */
  readonly addresses: readonly string[]
  /** What went wrong otherwise. */
  readonly errors: readonly string[]
}

/** The size of what an instruction loads or stores, as the engines' names say it: `I32Load8U`, `V128Store`. */
function sizeOf(op: string): number {
  const bits = /(?:Load|Store)(\d+)/.exec(op)?.[1] ?? /^[A-Z](\d+)/.exec(op)?.[1]
  if (!bits) throw new Error(`no size is known for ${op}`)
  return Number(bits) / 8
}

/** The module for lanes on a room of its own, with a small kernel behind it and a process that makes every call. */
class Room {
  private readonly memory = new WebAssembly.Memory({ initial: PAGES, maximum: PAGES, shared: true })
  private readonly bytes = new Uint8Array(this.memory.buffer)
  private readonly view = new DataView(this.memory.buffer, START, WINDOW_BYTES)
  private readonly h = new Hand(false)
  private readonly core = this.h.world.kernel.core as unknown as RustCore
  private readonly current: WebAssembly.Global<"i32">
  private readonly apart: WebAssembly.Global<"i32">
  private readonly exports: Readonly<Record<string, Export>>
  private readonly reached = new Set<number>()
  private readonly strays = new Map<string, string>()
  private readonly errors: string[] = []
  private now = ""
  private way = SHORT_WAY
  /** What a long write into a file has left after its first step. */
  private left = 0
  /** What the try before the next one has done, or 0. */
  private done = 0
  /** The same for each call. */
  private behind = 0
  /** Runs before the module loads something from the list of pieces. */
  private beforeList: () => void = () => {}
  private readonly file = this.openLong()
  private readonly free = this.h.open("/open/a", { write: true })
  private readonly directory = this.h.open("/open", { flags: Open.DIRECTORY })
  private readonly root = this.openRoot()
  private readonly child = childOf(this.h, this.h.task)
  private readonly events: Events
  private readonly rights: Readonly<Record<string, Right>>

  constructor(
    module: WebAssembly.Module,
    private readonly sites: readonly Site[],
  ) {
    this.bytes.fill(AROUND)
    this.bytes.fill(0, START, START + WINDOW_BYTES)
    const { exports } = new WebAssembly.Instance(module, {
      program: { memory: this.memory },
      room: { start: START },
      kernel: { ...this.core.kernel, ...this.writes() },
      stage: this.stage(),
      host: this.host(),
      slow: Object.fromEntries(
        offeredBy(module).map(({ whole }) => [
          whole,
          (() => Answer.NOT_HERE) as WebAssembly.ImportValue,
        ]),
      ),
      sim: this.sim(),
    })
    this.exports = exports as unknown as Record<string, Export>
    this.current = exports.current as WebAssembly.Global<"i32">
    this.apart = exports.apart as WebAssembly.Global<"i32">
    this.events = this.newEvents()
    this.rights = this.allRights()
    this.prepare()
  }

  /** As the host opens it for a program. */
  private openRoot(): number {
    const fd = this.h.open("/")
    const { words } = this.h.world
    words[PROC_BASE + this.h.task.slot * P.WORDS + P.Fds + fd]! |= FD_PREOPEN
    return fd
  }
  private newEvents(): Events {
    this.enter(this.h.task.slot)
    const { exports } = this
    const [event, epoll, timer, watcher] = [
      exports[`${PROC}.eventfd`]!(1, 0),
      exports[`${PROC}.epoll_create1`]!(0),
      exports[`${PROC}.timerfd_create`]!(Clock.MONOTONIC, 0),
      exports[`${FS}.inotify_init1`]!(0),
    ]
    this.numbers()
    const errno = exports[`${PROC}.epoll_ctl`]!(epoll, Ctl.ADD, event, EVENT)
    if (errno !== 0) this.errors.push(`epoll_ctl: ${errno}`)
    return { event, epoll, timer, watcher }
  }
  /** One whose reads take several steps. */
  private openLong(): number {
    this.h.world.files.putNow(LONG_FILE, new Uint8Array(LONG_BYTES), MODE)
    return this.h.open(LONG_FILE, { write: true })
  }
  /**
   * The kernel's, but a call that may have several steps gets only a part of each one out, as into a pipe that is nearly full or a
   * file on a full disk. Without the limit a list may have gigabytes, and all of those go at once. The names of a directory come in
   * several steps too, and the disk has none for the second one when the list begins at `SOME_NAMES`. A read for no bytes is right,
   * while the kernel's own one always refuses it or waits.
   */
  private writes(): Imports[string] {
    type Made = (...args: Args) => bigint
    const { list, write, rest } = this.core.kernel as unknown as {
      readonly list: Made
      readonly write: Made
      readonly rest: Made
    }
    const some = (bytes: number): number =>
      this.way.isWhole || bytes > LONG_BYTES ? bytes : Math.min(bytes, SHORT)
    const calls = {
      list: (caller: number, fd: number, from: bigint, room: number) => {
        if (from === SOME_NAMES) return (NO_MORE << 32n) | BigInt(BYTES)
        return from === NO_MORE ? BigInt(Answer.NEEDS) : list(caller, fd, from, room)
      },
      ask_disk: () => BigInt(-Errno.IO),
      read_nothing: () => 0n,
      write: (caller: number, fd: number, at: number, bytes: number, how: number) =>
        how & Step.MORE ? BigInt(some(bytes)) : write(caller, fd, at, bytes, how),
      take_pages: (_caller: number, _fd: number, _at: number, bytes: number) =>
        this.way.hasPages ? BigInt(Math.max(some(bytes), Math.min(bytes, IN_PAGES))) : NOT_HERE,
      write_pages: (_caller: number, _fd: number, _at: number, bytes: number) => {
        const gone = some(bytes)
        this.left = bytes - gone
        return BigInt(gone)
      },
      rest: (caller: number) => (this.left > 0 ? BigInt(this.left) : rest(caller)),
    }
    return calls as unknown as Imports[string]
  }

  private stray(what: string): void {
    if (!this.strays.has(this.now)) this.strays.set(this.now, what)
  }
  /** Looks at an address before anything happens there. */
  private sim(): Imports[string] {
    const pause = (site: number, address: number): void => {
      this.reached.add(site)
      const at = (address >>> 0) - START
      const { op } = this.sites[site]!
      if (at < 0 || at + sizeOf(op) > WINDOW_BYTES) this.stray(`${op} at ${at}`)
      if (at >= LIST && at < FIRST) this.beforeList()
    }
    const never = (): never => {
      throw new Error("this instruction has no place in the module")
    }
    const others = Object.fromEntries(
      ["copy", "fill", "notify", "wait", "wait64"].map((name) => [
        name,
        never as WebAssembly.ImportValue,
      ]),
    )
    return { ...others, pause: pause as WebAssembly.ImportValue }
  }
  /** As in a Worker, where the bytes come from the window. It says nothing about addresses that are wrong. */
  private stage(): Imports[string] {
    const named = (at: number, bytes: number): Uint8Array => {
      const [from, length] = [at >>> 0, bytes >>> 0]
      if (from + length > WINDOW_BYTES) this.stray(`${length} bytes at ${from} over the stage`)
      return this.bytes.subarray(START, START + WINDOW_BYTES).subarray(from, from + length)
    }
    const { stage } = this.core
    const fill = (from: number, offset: number, bytes: number): void =>
      stage.set(named(from, bytes), offset)
    const empty = (offset: number, to: number, bytes: number): void => {
      const place = named(to, bytes)
      place.set(stage.subarray(offset, offset + place.length))
    }
    const pour = (from: number, bytes: number): void => void named(from, bytes)
    return { fill, empty, pour } as unknown as Imports[string]
  }
  /** Nothing waits: a signal cuts each wait off at once. */
  private host(): Imports[string] {
    const answers = {
      ...Object.fromEntries(["wait", "wait_once", "wait_on"].map((name) => [name, () => EINTR])),
      ...Object.fromEntries(
        [
          "may_sleep",
          "called",
          "over",
          "broken_pipe",
          "progress",
          "let_go",
          "handles",
          "hands_on",
          "go_on_from",
          "alarm_is_set",
        ].map((name) => [name, () => 0]),
      ),
      done_before: () => {
        const { done } = this
        this.done = 0
        return done
      },
      now: () => 0,
      of_shared: (moment: number) => moment,
      of_wall: (moment: number) => moment,
      wait_for_lock: () => this.core.around.awaitLock(),
    }
    return answers as unknown as Imports[string]
  }

  // The calls as they are right

  private path(at: number, text: string): [at: number, bytes: number] {
    return [at, new TextEncoder().encodeInto(text, this.bytes.subarray(START + at)).written]
  }
  private allRights(): Readonly<Record<string, Right>> {
    const { file, directory, root } = this
    const { event, epoll, timer, watcher } = this.events
    const known = this.path(FIRST, "/open/a")
    const from = [AT_CWD, FOLLOW] as const
    const fresh = this.path(FIRST, "/open/a")
    const other = [SECOND, 7] as const
    const rewind = (): void => void this.exports[`${WASI}.fd_seek`]!(file, 0n, Whence.SET, OUT)
    // Some lists are very long, and without this the bytes would fill the disk.
    const cut = (): void =>
      void this.exports[`${FS}.path_truncate`]!(
        AT_CWD,
        ...this.path(THIRD, LONG_FILE),
        BigInt(LONG_BYTES),
      )
    const beforeWrite = (): void => {
      cut()
      rewind()
    }
    const send = (signal: Signal) => (): void =>
      void this.exports[`${PROC}.kill`]!(this.h.task.pid, signal)
    const link = (): void => void this.path(FIRST, "/l1")
    const change = [epoll, Ctl.MOD, event, EVENT] as const
    // A call with another address has asked for something else.
    const hear = (): void => void this.exports[`${PROC}.epoll_ctl`]!(...change)
    const times = [0n, 0n, 0] as const
    const folder = this.path(THIRD, "/open")
    const enterFolder = (): void => void this.exports[`${FS}.chdir`]!(...this.path(THIRD, "/open"))
    const wasi: Readonly<Record<string, Right>> = {
      fd_fdstat_get: { args: [file, OUT] },
      fd_filestat_get: { args: [file, OUT] },
      fd_prestat_dir_name: { args: [root, BUFFER, 1] },
      fd_prestat_get: { args: [root, OUT] },
      fd_read: { args: [file, LIST, 2, OUT], before: rewind },
      fd_write: { args: [file, LIST, 2, OUT], before: beforeWrite },
      fd_pread: { args: [file, LIST, 2, 0n, OUT] },
      fd_pwrite: { args: [file, LIST, 2, 0n, OUT], before: cut },
      fd_readdir: { args: [directory, BUFFER, 512, 0n, OUT] },
      fd_seek: { args: [file, 0n, Whence.SET, OUT] },
      fd_tell: { args: [file, OUT] },
      path_create_directory: { args: [AT_CWD, ...fresh] },
      path_filestat_get: { args: [...from, ...known, OUT] },
      path_filestat_set_times: { args: [...from, ...known, ...times] },
      path_link: { args: [AT_CWD, 0, ...known, AT_CWD, ...other] },
      path_open: { args: [...from, ...known, 0, RIGHTS, 0n, 0, OUT] },
      path_readlink: { args: [AT_CWD, FIRST, 3, BUFFER, BYTES, OUT], before: link },
      path_remove_directory: { args: [AT_CWD, ...fresh] },
      path_rename: { args: [AT_CWD, ...known, AT_CWD, ...known] },
      path_symlink: { args: [...other, AT_CWD, ...known] },
      path_unlink_file: { args: [AT_CWD, ...other] },
    }
    const fs: Readonly<Record<string, Right>> = {
      chdir: { args: folder, before: () => void this.path(THIRD, "/open") },
      fd_filestat_ext: { args: [file, OUT, STAT_BYTES] },
      fd_lock: {
        args: [file, Command.GET, LockMode.WRITE, Whence.SET, 0n, 0n, OUT],
        other: [this.free, Command.GET, LockMode.WRITE, Whence.SET, 0n, 0n, OUT],
      },
      fd_statfs: { args: [file, OUT, STATFS_BYTES] },
      // As long as the answer, so that the last byte of the room is used. The same for the one event of `epoll_pwait`.
      getcwd: { args: [BUFFER, folder[1], OUT], before: enterFolder },
      inotify_add_watch: { args: [watcher, ...known, Change.GONE] },
      path_access: { args: [AT_CWD, ...known, 0, FOLLOW] },
      path_create_directory_mode: { args: [AT_CWD, ...fresh, MODE] },
      path_filestat_ext: { args: [...from, ...known, OUT, STAT_BYTES] },
      path_filestat_set_mode: { args: [AT_CWD, ...known, FOLLOW, MODE] },
      path_mkfifo: { args: [AT_CWD, ...fresh, MODE] },
      path_open_mode: { args: [...from, ...known, 0, RIGHTS, 0n, 0, MODE, OUT] },
      path_truncate: {
        args: [AT_CWD, ...known, 4096n],
        other: [AT_CWD, ...this.path(THIRD, FAR_APART), 0n],
        before: () => void this.path(THIRD, FAR_APART),
      },
      path_statfs: { args: [...from, ...known, OUT, STATFS_BYTES] },
      sysinfo: { args: [OUT, SYSINFO_BYTES] },
      umask: { args: [0, OUT] },
    }
    const { EXITED, NOHANG, NOWAIT, WUSAGE } = WaitOption
    const proc: Readonly<Record<string, Right>> = {
      children_cpu_time: { args: [OUT] },
      claim_signal: { args: [OUT], before: send(Signal.INT) },
      clock_nanosleep: { args: [Clock.MONOTONIC, 0, NUMBERS, OUT] },
      epoll_ctl: { args: change },
      epoll_pwait: { args: [epoll, BUFFER, 1, 0n, NUMBERS + 8, OUT], before: hear },
      itimer_get: { args: [REAL_TIMER, OUT] },
      itimer_set: { args: [REAL_TIMER, NUMBERS, OUT] },
      pipe2: { args: [OUT, 0] },
      prlimit: { args: [0, Resource.PROCESSES, NEXT, OUT] },
      signal_mask: { args: [MaskChange.Block, NUMBERS + 8, OUT] },
      signal_pending: { args: [OUT] },
      signalfd: { args: [-1, NUMBERS + 8, 0] },
      sigsuspend: { args: [NUMBERS + 8, 8] },
      sigtimedwait: { args: [INFO, OUT, BUFFER, NUMBERS], before: send(Signal.HUP) },
      timerfd_gettime: { args: [timer, OUT] },
      timerfd_settime: { args: [timer, 0, NUMBERS, OUT] },
      waitid: { args: [WaitId.ALL, 0, EXITED | NOHANG | NOWAIT | WUSAGE, OUT] },
    }
    const named = (space: string, calls: typeof wasi): [string, Right][] =>
      Object.entries(calls).map(([name, right]) => [`${space}.${name}`, right])
    return Object.fromEntries(named(WASI, wasi).concat(named(FS, fs), named(PROC, proc)))
  }
  private enter(slot: number): void {
    this.current.value = this.core.caller(slot)
  }
  /** What the calls need besides their arguments. */
  private prepare(): void {
    const { child, exports, file, h } = this
    this.now = "to prepare"
    makeFarApart(h, FAR_APART)
    this.enter(child.slot)
    const whole = [LockMode.WRITE, Whence.SET, 0n, 0n, OUT] as const
    const locked = exports[`${FS}.fd_lock`]!(file, Command.SET, ...whole)
    this.enter(h.task.slot)
    this.numbers()
    const blocked = exports[`${PROC}.signal_mask`]!(MaskChange.Block, INFO, 0)
    const handles = exports[`${PROC}.signal`]!(Signal.INT, SignalMode.HANDLE)
    if (locked || blocked || handles) this.errors.push(`to prepare: ${[locked, blocked, handles]}`)
    // A second child, because locks go with their process.
    h.world.kernel.end(childOf(h, h.task).slot, 0)
  }
  /**
   * The numbers that a call finds at an address: a second and no signal, limits that anybody may set again, the signal that is
   * asked for, and that somebody wants to read.
   */
  private numbers(): void {
    const { view } = this
    view.setBigUint64(NUMBERS, 1n, true)
    view.setBigUint64(NUMBERS + 8, 0n, true)
    for (const at of [NEXT, NEXT + 8]) view.setBigUint64(at, 0n, true)
    view.setBigUint64(INFO, SENT, true)
    view.setUint32(EVENT, Ready.In, true)
  }
  private piece(index: number, at: number, bytes: number): void {
    this.view.setUint32(LIST + index * PIECE_BYTES, at, true)
    this.view.setUint32(LIST + index * PIECE_BYTES + PIECE_LENGTH, bytes, true)
  }

  // Every kind of address

  /** An earlier call may have changed anything in the room, so all that this one needs is put there first. */
  private make(
    call: string,
    args: Args,
    second: readonly [at: number, bytes: number] = [BUFFER, this.way.second],
  ): number | undefined {
    const { before } = this.rights[call]!
    for (const at of [START, START + WINDOW_BYTES - END_BYTES])
      this.bytes.fill(0, at, at + END_BYTES)
    this.piece(0, BUFFER, this.way.first)
    this.left = 0
    this.done = this.behind
    this.piece(1, ...second)
    this.enter(this.h.task.slot)
    this.path(FIRST, "/open/a")
    this.path(SECOND, "/open/b")
    this.numbers()
    this.exports[`${PROC}.signal_mask`]!(MaskChange.Set, INFO, 0)
    before?.()
    let answer: number | undefined
    try {
      answer = this.exports[call]!(...args)
    } catch (error) {
      // Without the limit an address may lie outside of all memory. The pause before it has told that.
      if (!this.strays.has(this.now)) this.errors.push(`${call}(${args}): ${String(error)}`)
    }
    this.forget()
    return answer
  }
  /** Closes what a call that opens something has left, and takes the signal that nobody has taken: it would keep the mask as it is. */
  private forget(): void {
    const { five } = this.h.world
    const { file, free, directory, root } = this
    const last = Math.max(file, free, directory, root, ...Object.values(this.events))
    for (const fd of [1, 2]) five.close(last + fd)
    this.exports[`${PROC}.claim_signal`]!(OUT)
  }
  private *changed(args: Args, { kind, at: i, bytes }: Part): Generator<Args> {
    if (kind === Kind.Fixed) for (const at of addressesFor(bytes)) yield args.with(i, at)
    if (!PAIRS.includes(kind)) return
    const right = Number(args[i + 1])
    for (const at of addressesFor(Math.max(right * bytes, REGISTERS))) yield args.with(i, at)
    for (const at of FEW)
      for (const count of countsAt(at, bytes)) yield args.with(i, at).with(i + 1, count)
  }
  /** One piece of the list leads elsewhere, from the start on or from the moment when the list was looked at. */
  private pieces(call: string, { args }: Right): readonly string[] {
    const [known, later] = [`${call}: a piece`, `${call}: a piece that changes`]
    const changes = addressesFor(BYTES)
      .map((at) => [at, BYTES] as const)
      .concat(FEW.flatMap((at) => countsAt(at, 1).map((bytes) => [at, bytes] as const)))
    for (const [at, bytes] of changes) {
      this.now = known
      this.make(call, args, [at, bytes])
      this.now = later
      let loads = 0
      // Two pieces with two numbers each.
      this.beforeList = () => {
        if (++loads === 5) this.piece(1, at, bytes)
      }
      this.make(call, args)
      this.beforeList = () => {}
    }
    return [known, later]
  }
  /** The call as it is right, and with each of its addresses changed. Answers what these are. */
  private *all(call: string, right: Right): Generator<string> {
    this.now = call
    // The first one may remove what it names, and those after it find nothing.
    this.make(call, right.args)
    if (right.other) this.make(call, right.other)
    const answer = this.make(call, right.args)
    if (answer === Answer.NOT_HERE) this.errors.push(`${call} is not made in Rust`)
    for (const part of SHAPES.get(call)!.parts) {
      if (part.kind === Kind.I32 || part.kind === Kind.I64) continue
      this.now = `${call}: argument ${part.at}`
      for (const args of this.changed(right.args, part)) this.make(call, args)
      // Otherwise the next address would be tried on a call that fails before it gets there.
      const now = this.make(call, right.args)
      if (now !== answer) this.errors.push(`${this.now}: afterwards ${now} instead of ${answer}`)
      yield this.now
    }
  }
  /** The second try of a write that only waits until it is saved. It has written everything, so it goes by no other address. */
  private saved(call: string, { args }: Right): string {
    const out = args.length - 1
    this.now = `${call}: argument ${out} when it is saved`
    this.apart.value = 1
    this.behind = TO_SAVE | BYTES
    for (const at of addressesFor(BYTES_OF_COUNT).concat(OUT)) {
      this.make(call, args.with(out, at))
      if (this.done !== 0) this.errors.push(`${call} does not ask what is done already`)
    }
    this.behind = 0
    this.apart.value = 0
    return this.now
  }
  /** The second try of a call that has moved all of its first piece and half of the second one. Its list may lead anywhere by now. */
  private goneOn(call: string, right: Right): void {
    this.apart.value = 1
    this.behind = this.way.first + this.way.second / 2
    this.pieces(call, right)
    this.behind = 0
    this.apart.value = 0
  }
  /** A list whose second step the disk can't bring. The program gets the names of the first one, and how many bytes they have. */
  private cutShort(call: string, { args }: Right): string {
    const out = args.length - 1
    this.now = `${call}: argument ${out} when the list is cut short`
    this.view.setUint32(OUT, 0, true)
    for (const at of addressesFor(BYTES_OF_COUNT).concat(OUT))
      this.make(call, args.with(out - 1, SOME_NAMES).with(out, at))
    if (this.view.getUint32(OUT, true) !== BYTES) this.errors.push(`${call} loses its first names`)
    return this.now
  }
  /** A read of one piece that is empty. It asks the file all the same. */
  private emptied(call: string, { args }: Right): string {
    const out = args.length - 1
    this.now = `${call}: argument ${out} when it reads nothing`
    this.way = EMPTY_FIRST
    this.view.setUint32(OUT, BYTES, true)
    for (const at of addressesFor(BYTES_OF_COUNT).concat(OUT))
      this.make(call, args.with(out - 1, 1).with(out, at))
    if (this.view.getUint32(OUT, true) !== 0)
      this.errors.push(`${call} does not say that it read 0`)
    return this.now
  }
  sweep(): Seen {
    const calls = Object.keys(this.exports).filter((name) =>
      SHAPES.get(name)?.parts.some(({ kind }) => kind !== Kind.I32 && kind !== Kind.I64),
    )
    const addresses = new Set<string>()
    for (const call of calls) {
      const right = this.rights[call]
      if (!right) {
        this.errors.push(`nobody has said how ${call} is made`)
        continue
      }
      for (const way of MOVES.includes(call) ? WAYS : [SHORT_WAY]) {
        this.way = way
        for (const address of this.all(call, right)) addresses.add(address)
        if (!MOVES.includes(call)) continue
        for (const address of this.pieces(call, right)) addresses.add(address)
      }
    }
    for (const way of [EMPTY_FIRST, SHORT_WAY]) {
      this.way = way
      for (const call of MOVES) this.goneOn(call, this.rights[call]!)
    }
    for (const call of WRITES) addresses.add(this.saved(call, this.rights[call]!))
    addresses.add(this.cutShort(LIST_NAMES, this.rights[LIST_NAMES]!))
    addresses.add(this.emptied(READ, this.rights[READ]!))
    const { bytes, sites, strays, errors, reached } = this
    const isAround = (_: number, at: number): boolean => at < START || at >= START + WINDOW_BYTES
    if (strays.size === 0 && bytes.some((byte, at) => isAround(byte, at) && byte !== AROUND))
      errors.push("something around the room has changed")
    const unreached = sites
      .filter((_, site) => !reached.has(site))
      .map(({ function: name, op, offset }) => `${name} ${op} at ${offset}`)
    return { strays, unreached, addresses: Array.from(addresses), errors }
  }
}

const PROGRAM = "bridge/src/program.rs"
const LIMIT = "at as u64 + bytes as u64 <= WINDOW_BYTES as u64"
const scratch = copyCrates("waffle-lane-room-")
const source = join(scratch, CRATES, PROGRAM)
const original = readFileSync(source, "utf8")
let tool: string | undefined
/** Builds the module with this instead of the limit, and makes all calls. */
async function seenWith(limit: string): Promise<Seen> {
  if (original.split(LIMIT).length !== 2) throw new Error(`${PROGRAM} has another limit now`)
  writeFileSync(source, original.replace(LIMIT, limit))
  tool ??= buildPauses(REPOSITORY)
  const [module, sites] = watchLanes(scratch, tool, join(scratch, "lanes"))
  const compiled = await WebAssembly.compile(readFileSync(module))
  return new Room(compiled, JSON.parse(readFileSync(sites, "utf8")) as Site[]).sweep()
}
/** Every address of a call has to be caught with this instead of the limit, but these. */
const isCaught =
  (limit: string, but: readonly string[] = []) =>
  async (f: Findings): Promise<void> => {
    const { strays, addresses } = await seenWith(limit)
    const missed = addresses.filter((address) => !strays.has(address)).toSorted()
    f.equal("addresses that nobody has caught", missed.join("; "), but.join("; "))
  }
const cases: Cases = {
  "no address leads out of the room": async (f) => {
    const { strays, unreached, addresses, errors } = await seenWith(LIMIT)
    f.isTrue(`only ${addresses.length} addresses`, addresses.length > MOVES.length)
    for (const [call, stray] of strays) f.wrong.push(`${call}: ${stray}`)
    f.equal("loads and stores that no call has reached", unreached.join("; "), "")
    f.equal("errors", errors.slice(0, 10).join("; "), "")
  },
  "without the limit": isCaught("at as u64 + bytes as u64 <= u64::MAX"),
  "with a limit whose sum wraps": isCaught("at.wrapping_add(bytes) <= WINDOW_BYTES"),
  // The last bytes of these times mean nothing, and nobody reads them.
  "with a limit of one byte more": isCaught("at as u64 + bytes as u64 <= WINDOW_BYTES as u64 + 1", [
    `${PROC}.clock_nanosleep: argument 2`,
    `${PROC}.clock_nanosleep: argument 3`,
    `${PROC}.sigtimedwait: argument 3`,
    `${PROC}.timerfd_settime: argument 2`,
  ]),
}
await chooseCore(process.env.LAB_CORE, coreFile)
await runCases(cases, () => false)
