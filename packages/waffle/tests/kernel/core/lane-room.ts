/**
 * A program behind a lane writes what it likes into its window, and the core in Rust works on a copy of that in the memory with the
 * kernel's tables. So every call gets every kind of address and length here: just before the ends of its room, at them and behind
 * them, and so long that the sum wraps. None may lead out of the room, and no load or store of the module may be left out.
 *
 * Then the limit is taken out of the module, and every call has to be caught. It builds the module for that, with
 * `LAB_CORE=rust bun packages/waffle/tests/kernel/core/lane-room.ts [CASE...]`. Set `CARGO_TARGET_DIR` to share what it compiles.
 */
import { endProcess } from "../processes.ts"
import { readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { Sub } from "../../../kernel/abi/poll-wire.ts"
import {
  INET4_BYTES,
  Message,
  OptionLevel,
  SocketOption,
  TypeFlag,
} from "../../../kernel/abi/socket-wire.ts"
import {
  Clock,
  EINTR,
  Open,
  Resource,
  RIGHT_READ,
  RIGHT_WRITE,
  SetTime,
  SignalMode,
  WaitId,
  WaitOption,
  Whence,
} from "../../../kernel/abi/wire.ts"
import { FOLLOW, STAT_BYTES } from "../../../kernel/abi/file-calls.ts"
import { Ctl } from "../../../kernel/tables/events.ts"
import { LockMode } from "../../../kernel/tables/file-locks.ts"
import { Domain, Shut, SocketType } from "../../../kernel/tables/sockets.ts"
import { Ioctl, PtyFlag } from "../../../kernel/tables/termios.ts"
import { AREA } from "../../../kernel/core/area.ts"
import { type Imports, offeredBy, type RustCore } from "../../../kernel/core/core.ts"
import { Answer, Step } from "../../../kernel/core/shared-numbers.ts"
import { Pages } from "../../../kernel/shared-memory/calls.ts"
import { AHEAD_BYTES, WINDOW_BYTES } from "../../../kernel/lane/layout.ts"
import { copiesOf, unsigned } from "../../../kernel/lane/room.ts"
import { Kind, type Part, SHAPES } from "../../../kernel/lane/shapes.ts"
import { buildPauses, watchLanes } from "../../../scripts/build-kernel.ts"
import { Hand } from "../../../../../lab/combined/core/cases.ts"
import { Change } from "../../../kernel/tables/watches.ts"
import { Errno, FD_PREOPEN, P, PROC_BASE, Signal } from "../../../kernel/tables/layout.ts"
import { MaskChange, Ready } from "../../../kernel/tables/process.ts"
import { LockKeeper } from "../lock-keeper.ts"
import { AT_CWD } from "../world.ts"
import { Command } from "./added.ts"
import { coreFile } from "./files.ts"
import { type Cases, type Findings, runCases } from "./findings.ts"
import { File } from "./mapping-pages/file.ts"
import { mountProc } from "./outside.ts"
import { copyCrates, CRATES, REPOSITORY } from "./planted.ts"
import { atMoment, inTime, putQuestions, toRead } from "./polling.ts"
import { makeFarApart, resize } from "./programs.ts"
import { childOf } from "./relatives.ts"
import { nameForWasm } from "./replies.ts"
import type { Site } from "./sim.ts"
import { inet } from "./socket-steps.ts"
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
/** The same for sockets and `poll`: how much room there is for an address, three addresses, what is asked, and that with times to come. */
const [LENGTH, PEER, FREE, LISTENER, ASKED, LATER] = [10496, 10560, 10576, 10592, 12288, 12544]
const LATER_MS = 1000
const ADDRESSES = [
  [PEER, 5000],
  [FREE, 5001],
  [LISTENER, 5002],
] as const
const PENDING = 4
/** What an option has, and as many bytes as a connection takes. */
const [WORD, RING_BYTES] = [4, 65536]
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
const [LONG_FILE, FAR_APART, SHARED] = ["/open/long", "/open/apart", "/open/shared"]
const LONG_BYTES = 3 * AREA.STAGE_BYTES
const RIGHTS = BigInt(RIGHT_READ | RIGHT_WRITE)
const WASI = "wasi_snapshot_preview1"
const [FS, PROC, NET] = ["runtime_fs", "runtime_proc", "runtime_net"]
const SENT = 1n << BigInt(Signal.HUP - 1)
const PAIRS: readonly Kind[] = [Kind.Input, Kind.Output, Kind.Partial]
/** Those that have a list of pieces. */
const MOVES = ["fd_read", "fd_write", "fd_pread", "fd_pwrite"].map((name) => `${WASI}.${name}`)
const WRITES = ["fd_write", "fd_pwrite"].map((name) => `${WASI}.${name}`)
const LIST_NAMES = `${WASI}.fd_readdir`
const READ = `${WASI}.fd_read`
/** The calls that look for something by its path, and a path that nobody follows without the lock. */
const goesByPath = (call: string): boolean => call.includes(".path_") || call === `${FS}.chdir`
const THROUGH_PROC = "/proc/self/cwd/a"
/** Those of them that can empty a file which is mapped. */
const TRUNCATE = `${FS}.path_truncate`
const EMPTIES = [`${WASI}.path_open`, `${FS}.path_open_mode`, TRUNCATE]
/** Those that may do a part before they wait. */
const MESSAGES = [`${NET}.send`, `${NET}.recv`]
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
const [NOT_HERE, NEEDS] = [BigInt(Answer.NOT_HERE) << 32n, BigInt(Answer.NEEDS) << 32n]
/** A call that may be about a folder of the computer goes back to the import before it. Any other ends with an error, of either sign. */
const isNotMade = (answer = 0): boolean =>
  answer === Answer.NOT_HERE || Math.abs(answer) === Errno.IO
/** What the host says when `mapping_resize` has to come first, and what the kernel hears then. */
const GAP = -1
const Resize = { BEGIN: 1, READY: 3 } as const
/** Whether a write finds a gap in front of it, and at which step. */
enum Gap {
  None,
  First,
  Later,
}
/** Only a file can have a gap, and a long write into one always goes by pages. */
const GAP_WAYS = WAYS.filter(
  ({ first, second, hasPages = false }) => hasPages || first + second <= AREA.STAGE_BYTES,
)
/** Where a list begins that has some names, and whose next step needs more than the disk can bring. */
const [SOME_NAMES, NO_MORE] = [1001n, 1002n]

/** The address of a length is one too. */
const withLength = (part: Part): readonly Part[] =>
  part.kind === Kind.Sized
    ? [part, { ...part, kind: Kind.Fixed, at: part.count, bytes: WORD }]
    : [part]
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
      upTo(WINDOW_BYTES + AHEAD_BYTES, bytes),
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

/** Some bytes of the window, up to `end` and without it. */
interface Stretch {
  readonly from: number
  readonly end: number
}
/** What the lane copies from the room into the window after this call. */
const copiedAfter = (call: string, args: Args): readonly Stretch[] =>
  copiesOf(call, SHAPES.get(call)!).tells.map(({ kind, at, bytes, count }) => {
    const from = unsigned(args, at)
    return { from, end: from + (kind === Kind.Output ? unsigned(args, count) * bytes : bytes) }
  })

/** How a call is made when nothing is wrong with it. */
interface Right {
  readonly args: Args
  /** The same with another answer. */
  readonly other?: Args
  /** What has to be so for it to come to its end. */
  readonly before?: () => void
  /** So many bytes it puts where it has the length of the room for them. */
  readonly told?: number
  /** How often it looks at all of its list before it goes by that. */
  readonly looks?: number
  /** How many of its waits end because somebody has woken it, and not by a signal. */
  readonly wakes?: number
  /** It is made, and ends with this errno. */
  readonly fails?: number
}
type Rights = Readonly<Record<string, Right | readonly Right[]>>
/** Descriptors of what tells its reader something. The first one always does. */
interface Events {
  readonly event: number
  readonly epoll: number
  readonly timer: number
  readonly watcher: number
}
/** The two ends of a connection, one that others connect to, two datagram sockets that send to each other, one that hears no more, and a terminal. */
interface Sockets {
  readonly end: number
  readonly other: number
  readonly listener: number
  readonly datagrams: number
  readonly peer: number
  readonly shut: number
  readonly master: number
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
  /** See `copiedAfter`. Only while a call is made as it is right, because the others may name a place twice. */
  private copied: readonly Stretch[] = []
  /** The calls whose answer goes into the window, and then the lane copies what was there before over it. */
  private readonly undone = new Set<string>()
  private now = ""
  private way = SHORT_WAY
  /** What a long write into a file has left after its first step. */
  private left = 0
  /** What the try before the next one has done, or 0. */
  private done = 0
  /** The same for each call. */
  private behind = 0
  /** What is left of the waits that somebody ends, see `Right.wakes`. */
  private wakes = 0
  /** Another Worker, which takes the kernel's lock before a call when `isInTheWay`, and gives it back once the call waits for it. */
  private readonly keeper = new LockKeeper(this.h.world.kernel, this.h.other.kernel.worker)
  private isInTheWay = false
  private hasLock = false
  private hasWaited = false
  /** The next call finds its file mapped, and what it misses first is the part. */
  private isMapped = false
  private missesPart = false
  private hadPart = false
  /** The disk was asked once the call had the part. */
  private asksAfterPart = false
  /** The disk can't bring the second step of a list. */
  private isCutShort = false
  /** The next write is behind the end of a file with mapped parts, and somebody has to get the room in front of it ready. */
  private gap: Gap = Gap.None
  private hasGap = false
  /** Somebody makes the file shorter after the first step, so the gap is there only then. */
  private isCut = false
  /** Runs before the module loads something from the list of pieces. */
  private beforeList: () => void = () => {}
  private readonly file = this.openLong()
  private readonly free = this.h.open("/open/a", { write: true })
  private readonly directory = this.h.open("/open", { flags: Open.DIRECTORY })
  private readonly root = this.openRoot()
  private readonly child = childOf(this.h, this.h.task)
  private readonly events: Events
  private readonly sockets: Sockets
  /** The next descriptor that a call opens. */
  private readonly next: number
  private readonly rights: Rights
  /** So much room a program says that it has for an address. */
  private roomFor = INET4_BYTES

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
    this.sockets = this.newSockets()
    const created = this.exports[`${FS}.memfd_create`]!(FIRST, 0, 0, OUT)
    if (created !== 0) throw new Error(`memfd_create: ${created}`)
    const memfd = this.view.getUint32(OUT, true)
    const all = [this.file, this.free, this.directory, this.root, memfd]
    this.next = 1 + Math.max(...all, ...Object.values(this.events), ...Object.values(this.sockets))
    this.rights = this.allRights(memfd)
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
  private newSockets(): Sockets {
    const { exports, view } = this
    const must = (space: string, name: string, ...args: Args): void => {
      const errno = exports[`${space}.${name}`]!(...args)
      if (errno !== 0) this.errors.push(`${name}(${args.join()}): ${errno}`)
    }
    const socket = (type: SocketType): number => {
      must(NET, "socket", Domain.INET4, type, 0, OUT)
      return view.getUint32(OUT, true)
    }
    this.numbers()
    const [datagrams, peer, shut, listener] = [
      socket(SocketType.DGRAM),
      socket(SocketType.DGRAM),
      socket(SocketType.DGRAM),
      socket(SocketType.STREAM),
    ]
    must(NET, "bind", peer, PEER, INET4_BYTES)
    must(NET, "bind", datagrams, FREE, INET4_BYTES)
    must(NET, "connect", datagrams, PEER, INET4_BYTES)
    must(NET, "connect", peer, FREE, INET4_BYTES)
    must(NET, "connect", shut, PEER, INET4_BYTES)
    must(NET, "shutdown", shut, Shut.READ)
    must(NET, "bind", listener, LISTENER, INET4_BYTES)
    must(NET, "listen", listener, PENDING)
    must(PROC, "tty_openpt", PtyFlag.NOCTTY, OUT)
    const master = view.getUint32(OUT, true)
    must(PROC, "tty_ioctl", master, Ioctl.TIOCSPTLCK, NEXT)
    must(NET, "socketpair", Domain.UNIX, SocketType.STREAM, 0, OUT)
    const [end, other] = [view.getUint32(OUT, true), view.getUint32(OUT + WORD, true)]
    return { end, other, listener, datagrams, peer, shut, master }
  }
  /** One whose reads take several steps. */
  private openLong(): number {
    this.h.world.root.put(LONG_FILE, new Uint8Array(LONG_BYTES), MODE)
    return this.h.open(LONG_FILE, { write: true })
  }
  /**
   * The kernel's, but a call on the file that may have several steps gets only a part of each one out, as into a pipe that is nearly
   * full or on a full disk. Without the limit a list may have gigabytes, and all of those go at once. The names of a directory come in
   * several steps too, and the second one has none when the list begins at `SOME_NAMES`. A read for no bytes is right,
   * while the kernel's own one always refuses it or waits.
   */
  private writes(): Imports[string] {
    type Made = (...args: Args) => bigint
    const { kernel } = this.core
    const made = (name: string) => kernel[nameForWasm(kernel, name)] as unknown as Made
    const [list, write, rest] = [made("list"), made("write"), made("rest")]
    const some = (bytes: number): number =>
      this.way.isWhole || bytes > LONG_BYTES ? bytes : Math.min(bytes, SHORT)
    const isShort = (fd: number, how: number): boolean =>
      fd === this.file && (how & Step.MORE) !== 0
    const calls = {
      list: (caller: number, fd: number, from: bigint, room: number) => {
        if (from === SOME_NAMES) return (NO_MORE << 32n) | BigInt(BYTES)
        if (from === NO_MORE) return this.isCutShort ? BigInt(Answer.NEEDS) : 0n
        return list(caller, fd, from, room)
      },
      ask_disk: () => {
        this.asksAfterPart = this.hadPart
        return BigInt(-Errno.IO)
      },
      read_nothing: () => 0n,
      mapping_resize: (_caller: number, _fd: number, action: number) => {
        if (action === Resize.READY) this.hasGap = false
        return action === Resize.BEGIN ? 1 : 0
      },
      write: (caller: number, fd: number, at: number, bytes: number, how: number) => {
        if (this.hasGap) return NEEDS
        if (this.isCut) {
          this.isCut = false
          this.hasGap = true
          return BigInt(Math.ceil((bytes * 3) / 4))
        }
        return isShort(fd, how) ? BigInt(some(bytes)) : write(caller, fd, at, bytes, how)
      },
      take_pages: (_caller: number, fd: number, _at: number, bytes: number) =>
        this.way.hasPages && fd === this.file
          ? BigInt(Math.max(some(bytes), Math.min(bytes, IN_PAGES)))
          : NOT_HERE,
      write_pages: (_caller: number, _fd: number, _at: number, bytes: number) => {
        if (this.hasGap) return NEEDS
        const gone = some(bytes)
        this.left = bytes - gone
        return BigInt(gone)
      },
      rest: (caller: number) => (this.left > 0 ? BigInt(this.left) : rest(caller)),
    }
    return Object.fromEntries(
      Object.entries(calls).map(([name, call]) => [
        nameForWasm(kernel, name),
        call as WebAssembly.ImportValue,
      ]),
    )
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
  /**
   * As in a Worker, where the bytes come from the window. It says nothing about addresses that are wrong. Those behind the window are
   * of bytes that the program has sent ahead, and the Worker knows which ones there are. Here all of them are, outside of the memory.
   */
  private stage(): Imports[string] {
    const named = (at: number, bytes: number): Uint8Array => {
      const [from, length] = [at >>> 0, bytes >>> 0]
      if (from >= WINDOW_BYTES && from + length <= WINDOW_BYTES + AHEAD_BYTES)
        return new Uint8Array(length)
      if (from + length > WINDOW_BYTES) this.stray(`${length} bytes at ${from} over the stage`)
      return this.bytes.subarray(START, START + WINDOW_BYTES).subarray(from, from + length)
    }
    const { stage } = this.core
    const fill = (from: number, offset: number, bytes: number): void =>
      stage.set(named(from, bytes), offset)
    const empty = (offset: number, to: number, bytes: number): void => {
      const place = named(to, bytes)
      const at = to >>> 0
      if (this.copied.some(({ from, end }) => at < end && at + place.length > from))
        this.undone.add(this.now)
      place.set(stage.subarray(offset, offset + place.length))
    }
    const pour = (from: number, bytes: number): void => void named(from, bytes)
    return { fill, empty, pour } as unknown as Imports[string]
  }
  /** Nothing waits: a signal cuts a wait off at once, or somebody has woken the program already. */
  private host(): Imports[string] {
    const wait = (): number => (this.wakes-- > 0 ? 0 : EINTR)
    const answers = {
      ...Object.fromEntries(["wait", "wait_once", "wait_on"].map((name) => [name, wait])),
      ...Object.fromEntries(
        [
          "called",
          "over",
          "broken_pipe",
          "handles",
          "hands_on",
          "before_mask",
          "file_wait",
          "alarm_is_set",
        ].map((name) => [name, () => 0]),
      ),
      // A write that may not sleep ends before a gap that comes later, so it never asks for the room there.
      may_sleep: () => Number(this.gap === Gap.Later),
      done_before: () => {
        const { done } = this
        this.done = 0
        return done
      },
      file_need: () => (this.hasGap ? GAP : Number(this.missesPart)),
      file_take: () => {
        this.missesPart = false
        this.hadPart = true
        return 0
      },
      file_finish: () => {},
      now: () => 0,
      told: () => 0,
      of_shared: (moment: number) => moment,
      of_wall: (moment: number) => moment,
      wait_for_lock: () => {
        if (!this.hasLock) return this.core.around.awaitLock()
        this.letGo()
        this.hasWaited = true
      },
    }
    return answers as unknown as Imports[string]
  }

  private letGo(): void {
    if (this.hasLock) this.keeper.drop()
    this.hasLock = false
  }

  // The calls as they are right

  private path(at: number, text: string): [at: number, bytes: number] {
    return [at, new TextEncoder().encodeInto(text, this.bytes.subarray(START + at)).written]
  }
  private allRights(memfd: number): Rights {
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
    // This signal waits, and the call lets it in.
    const holdBack = (): void => {
      this.mask(Signal.INT)
      send(Signal.INT)()
    }
    // A pending handler makes the bridge read the mask again when the room is restored.
    const pending = (): void => {
      this.view.setBigUint64(INFO, 1n << BigInt(Signal.INT - 1), true)
      send(Signal.INT)()
    }
    const link = (): void => void this.path(FIRST, "/l1")
    const change = [epoll, Ctl.MOD, event, EVENT] as const
    // A call with another address has asked for something else.
    const hear = (): void => void this.exports[`${PROC}.epoll_ctl`]!(...change)
    // A call that changes neither time looks at nothing.
    const times = [0n, 0n, SetTime.ATIME] as const
    const folder = this.path(THIRD, "/open")
    const enterFolder = (): void => void this.exports[`${FS}.chdir`]!(...this.path(THIRD, "/open"))
    const { datagrams, master } = this.sockets
    const hearDatagram = (): void => this.send(this.sockets.peer, this.way.first + this.way.second)
    const hearsPeer = (): void => this.receive(this.sockets.peer)
    const poll = [ASKED, BUFFER, 2, OUT] as const
    // Nothing is ready, but both times are over.
    const isOver = [ASKED + Sub.BYTES, BUFFER, 2, OUT] as const
    const waits = [LATER, BUFFER, 2, OUT] as const
    const wasi: Rights = {
      fd_fdstat_get: { args: [file, OUT] },
      fd_filestat_get: { args: [file, OUT] },
      fd_prestat_dir_name: { args: [root, BUFFER, 1] },
      fd_prestat_get: { args: [root, OUT] },
      fd_read: [
        { args: [file, LIST, 2, OUT], before: rewind },
        { args: [datagrams, LIST, 2, OUT], before: hearDatagram, looks: 2 },
      ],
      fd_write: [
        { args: [file, LIST, 2, OUT], before: beforeWrite },
        { args: [datagrams, LIST, 2, OUT], before: hearsPeer, looks: 2 },
      ],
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
      poll_oneoff: [{ args: poll }, { args: isOver }, { args: waits, wakes: 1 }],
    }
    const fs: Rights = {
      memfd_create: { args: [...known, 0, OUT] },
      fd_get_seals: { args: [memfd, OUT] },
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
    const proc: Rights = {
      children_cpu_time: { args: [OUT] },
      claim_signal: { args: [OUT], before: send(Signal.INT) },
      clock_nanosleep: { args: [Clock.MONOTONIC, 0, NUMBERS, OUT] },
      epoll_ctl: { args: change },
      epoll_pwait: [
        { args: [epoll, BUFFER, 1, 0n, NUMBERS + 8, OUT], before: hear },
        { args: [epoll, BUFFER, 1, 0n, INFO, OUT], before: pending },
      ],
      itimer_get: { args: [REAL_TIMER, OUT] },
      itimer_set: { args: [REAL_TIMER, NUMBERS, OUT] },
      pipe2: { args: [OUT, 0] },
      ppoll: [
        { args: [...poll, NUMBERS + 8] },
        { args: [...poll, INFO], before: pending },
        { args: [...isOver, NUMBERS + 8] },
        { args: [...waits, NUMBERS + 8], wakes: 1 },
      ],
      prlimit: { args: [0, Resource.PROCESSES, NEXT, OUT] },
      signal_mask: [
        { args: [MaskChange.Block, NUMBERS + 8, OUT] },
        { args: [MaskChange.Block, INFO, OUT], before: pending },
        { args: [MaskChange.Set, NUMBERS + 8, OUT], before: holdBack },
      ],
      signal_pending: { args: [OUT] },
      signalfd: { args: [-1, NUMBERS + 8, 0] },
      sigsuspend: [{ args: [NUMBERS + 8, 8] }, { args: [INFO, 8], before: pending }],
      sigtimedwait: { args: [INFO, OUT, BUFFER, NUMBERS], before: send(Signal.HUP) },
      timerfd_gettime: { args: [timer, OUT] },
      timerfd_settime: { args: [timer, 0, NUMBERS, OUT] },
      tty_ioctl: [{ args: [master, Ioctl.TCGETS, OUT] }, { args: [master, Ioctl.TCSETS, OUT] }],
      tty_open_peer: { args: [master, PtyFlag.NOCTTY, OUT] },
      tty_openpt: { args: [PtyFlag.NOCTTY, OUT] },
      waitid: { args: [WaitId.ALL, 0, EXITED | NOHANG | NOWAIT | WUSAGE, OUT] },
    }
    const named = (space: string, calls: Rights): [string, Rights[string]][] =>
      Object.entries(calls).map(([name, right]) => [`${space}.${name}`, right])
    return Object.fromEntries(
      named(WASI, wasi).concat(named(FS, fs), named(PROC, proc), named(NET, this.netRights())),
    )
  }
  private netRights(): Rights {
    const { exports, next } = this
    const { end, other, listener, datagrams, peer, shut } = this.sockets
    const [bytes, from] = [
      [BUFFER, BYTES, 0],
      [SECOND, LENGTH],
    ] as const
    const [hear, hearDatagram] = [end, datagrams].map(
      (_, i) => (): void => this.send(i === 0 ? other : peer, BYTES),
    )
    const empty = (): void => this.receive(other)
    const open = (flag = 0) =>
      exports[`${NET}.socket`]!(Domain.INET4, SocketType.STREAM | flag, 0, OUT)
    const connectOne = (): void => {
      open(TypeFlag.NONBLOCK)
      exports[`${NET}.connect`]!(next, LISTENER, INET4_BYTES)
    }
    const onSocket = [datagrams, OptionLevel.SOCKET] as const
    const files = [THIRD, 2] as const
    const offer = (): void => {
      this.view.setUint32(THIRD, this.file, true)
      this.view.setUint32(THIRD + WORD, this.file, true)
    }
    const sendFiles = (): void => {
      // An invalid receive leaves the previous control message queued.
      this.receive(end)
      offer()
      exports[`${NET}.sendmsg`]!(other, ...bytes, 0, 0, ...files, OUT)
    }
    return {
      accept4: { args: [listener, ...from, 0, OUT], before: connectOne },
      bind: { args: [next, FREE, INET4_BYTES], before: () => void open() },
      connect: { args: [datagrams, PEER, INET4_BYTES] },
      getpeername: { args: [datagrams, ...from] },
      getsockname: { args: [datagrams, ...from] },
      getsockopt: { args: [...onSocket, SocketOption.TYPE, ...from], told: WORD },
      recv: [
        { args: [end, ...bytes, OUT], before: hear },
        { args: [datagrams, ...bytes, OUT], before: hearDatagram },
      ],
      recvfrom: [
        { args: [datagrams, ...bytes, ...from, OUT, NUMBERS], before: hearDatagram },
        { args: [end, ...bytes, ...from, OUT, NUMBERS], before: hear, told: 0 },
        { args: [shut, ...bytes, ...from, OUT, NUMBERS], told: 0 },
      ],
      recvmsg: [
        { args: [datagrams, ...bytes, ...from, 0, 0, OUT, NUMBERS, INFO], before: hearDatagram },
        {
          args: [end, ...bytes, ...from, ...files, OUT, NUMBERS, INFO],
          before: sendFiles,
          told: 0,
        },
      ],
      send: [{ args: [end, ...bytes, OUT], before: empty }, { args: [datagrams, ...bytes, OUT] }],
      sendmsg: [
        { args: [datagrams, ...bytes, PEER, INET4_BYTES, 0, 0, OUT] },
        {
          args: [end, ...bytes, 0, 0, ...files, OUT],
          before: () => {
            empty()
            offer()
          },
        },
      ],
      sendto: { args: [datagrams, ...bytes, PEER, INET4_BYTES, OUT] },
      setsockopt: { args: [...onSocket, SocketOption.REUSEADDR, NUMBERS, WORD] },
      socket: { args: [Domain.INET4, SocketType.STREAM, 0, OUT] },
      socketpair: { args: [Domain.UNIX, SocketType.STREAM, 0, OUT] },
    }
  }
  /** So that somebody else has something to receive. */
  private send(fd: number, bytes: number): void {
    this.exports[`${NET}.send`]!(fd, BUFFER, bytes, Message.DONTWAIT, OUT)
  }
  /** Whatever somebody has sent there makes room for more. */
  private receive(fd: number): void {
    this.exports[`${NET}.recv`]!(fd, BUFFER, RING_BYTES, Message.DONTWAIT, OUT)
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
    // A second child, because locks go with their process.
    endProcess(h.world.kernel, childOf(h, h.task).slot, 0)
    // A program has the first part of this one mapped. That comes last: nobody forks while a mapping is made.
    const shared = h.open(SHARED, { flags: Open.CREAT, write: true })
    const sized = resize(h, shared, PAGE)
    new File(h, shared, PAGE).run(Pages.Load)
    h.world.five.close(shared)
    const all = [locked, blocked, handles, sized]
    if (all.some((errno) => errno !== 0)) this.errors.push(`to prepare: ${all}`)
  }
  /**
   * The numbers that a call finds at an address: a second and no signal, limits that anybody may set again, the signal that is
   * asked for, that somebody wants to read, addresses with their room, and what a `poll` asks.
   */
  private numbers(): void {
    const { view } = this
    view.setBigUint64(NUMBERS, 1n, true)
    // `struct itimerval` is the longest of them, and has all 32 bytes.
    for (const at of [8, 16, 24]) view.setBigUint64(NUMBERS + at, 0n, true)
    for (const at of [NEXT, NEXT + 8]) view.setBigUint64(at, 0n, true)
    view.setBigUint64(INFO, SENT, true)
    view.setUint32(EVENT, Ready.In, true)
    view.setUint32(LENGTH, this.roomFor, true)
    for (const [at, port] of ADDRESSES) this.bytes.set(inet(port), START + at)
    // At first there is no event yet.
    const times = (ms: number) => [inTime(Clock.MONOTONIC, ms), atMoment(Clock.MONOTONIC, ms)]
    putQuestions(view, ASKED, [toRead(this.events?.event ?? 0), ...times(0)])
    putQuestions(view, LATER, times(LATER_MS))
  }
  private piece(index: number, at: number, bytes: number): void {
    this.view.setUint32(LIST + index * PIECE_BYTES, at, true)
    this.view.setUint32(LIST + index * PIECE_BYTES + PIECE_LENGTH, bytes, true)
  }

  // Every kind of address

  /** An earlier call may have changed anything in the room, so all that this one needs is put there first. */
  private make(
    call: string,
    { args: right, before, wakes = 0 }: Right,
    args = right,
    second: readonly [at: number, bytes: number] = [BUFFER, this.way.second],
  ): number | undefined {
    for (const at of [START, START + WINDOW_BYTES - END_BYTES])
      this.bytes.fill(0, at, at + END_BYTES)
    this.piece(0, BUFFER, this.way.first)
    this.left = 0
    this.piece(1, ...second)
    this.enter(this.h.task.slot)
    this.path(FIRST, "/open/a")
    this.path(SECOND, "/open/b")
    this.numbers()
    this.mask(Signal.HUP)
    before?.()
    this.done = this.behind
    this.wakes = wakes
    this.hasWaited = false
    this.missesPart = this.isMapped
    this.hasGap = this.gap === Gap.First
    this.isCut = this.gap === Gap.Later
    this.hadPart = false
    this.asksAfterPart = false
    if (this.isInTheWay) this.keeper.take()
    this.hasLock = this.isInTheWay
    let answer: number | undefined
    try {
      answer = this.exports[call]!(...args)
    } catch (error) {
      // The program ends, where the pause before it hasn't told of the address already.
      this.stray(`${call}(${args}): ${String(error)}`)
    }
    this.letGo()
    this.forget()
    return answer
  }
  /** Closes what a call that opens something has left, and takes the signal that nobody has taken: it would keep the mask as it is. */
  private forget(): void {
    const { five } = this.h.world
    for (const more of [0, 1]) five.close(this.next + more)
    this.mask(Signal.HUP)
    this.exports[`${PROC}.claim_signal`]!(OUT)
  }
  /** The program holds back this signal and no other one. */
  private mask(signal: Signal): void {
    this.view.setBigUint64(INFO, 1n << BigInt(signal - 1), true)
    this.exports[`${PROC}.signal_mask`]!(MaskChange.Set, INFO, 0)
  }
  private *changed(
    { args, told = INET4_BYTES }: Right,
    { kind, at: i, bytes, count: to }: Part,
  ): Generator<Args> {
    if (kind === Kind.Fixed) for (const at of addressesFor(bytes)) yield args.with(i, at)
    if (kind === Kind.Sized) yield* this.sized(args, i, told)
    if (!PAIRS.includes(kind)) return
    const right = Number(args[to])
    for (const at of addressesFor(Math.max(right * bytes, REGISTERS))) yield args.with(i, at)
    // Both tries of a call have the same numbers, so none has done more than it was asked for.
    const canBe = (count: number): boolean => count >= this.behind
    for (const at of FEW)
      for (const count of countsAt(at, bytes).filter(canBe)) yield args.with(i, at).with(to, count)
  }
  /** With just enough room, and with all kinds of room. */
  private *sized(args: Args, i: number, told: number): Generator<Args> {
    const { roomFor } = this
    this.roomFor = told
    for (const at of addressesFor(told)) yield args.with(i, at)
    for (const at of FEW)
      for (const room of countsAt(at, 1)) {
        this.roomFor = room
        yield args.with(i, at)
      }
    this.roomFor = roomFor
  }
  /** One piece of the list leads elsewhere, from the start on or from the moment when the list was looked at. */
  private pieces(call: string, right: Right): readonly string[] {
    const { args, looks = 1 } = right
    const [known, later] = [`${call}: a piece`, `${call}: a piece that changes`]
    const changes = addressesFor(BYTES)
      .map((at) => [at, BYTES] as const)
      .concat(FEW.flatMap((at) => countsAt(at, 1).map((bytes) => [at, bytes] as const)))
    for (const [at, bytes] of changes) {
      this.now = known
      this.make(call, right, args, [at, bytes])
      this.now = later
      let loads = 0
      // Two pieces with two numbers each.
      this.beforeList = () => {
        if (++loads === 4 * looks + 1) this.piece(1, at, bytes)
      }
      this.make(call, right)
      this.beforeList = () => {}
    }
    return [known, later]
  }
  /** The call as it is right, and with each of its addresses changed. Answers what these are. */
  private *all(call: string, right: Right): Generator<string> {
    this.now = call
    this.copied = copiedAfter(call, right.args)
    // The first one may remove what it names, and those after it find nothing.
    this.make(call, right)
    if (right.other) this.make(call, right, right.other)
    const answer = this.make(call, right)
    this.copied = []
    const { fails } = right
    const isMade = fails === undefined ? !isNotMade(answer) : Math.abs(answer ?? 0) === fails
    if (!isMade) this.errors.push(`${call} is not made`)
    for (const part of SHAPES.get(call)!.parts.flatMap(withLength)) {
      if (part.kind === Kind.I32 || part.kind === Kind.I64) continue
      this.now = `${call}: argument ${part.at}`
      for (const args of this.changed(right, part)) this.make(call, right, args)
      // Otherwise the next address would be tried on a call that fails before it gets there.
      const now = this.make(call, right)
      if (now !== answer) this.errors.push(`${this.now}: afterwards ${now} instead of ${answer}`)
      yield this.now
    }
  }
  /** The second try of a write that only waits until it is saved. It has written everything, so it goes by no other address. */
  private saved(call: string): string {
    const right = this.rightsOf(call)[0]!
    const { args } = right
    const out = args.length - 1
    this.now = `${call}: argument ${out} when it is saved`
    this.apart.value = 1
    this.behind = TO_SAVE | BYTES
    for (const at of addressesFor(BYTES_OF_COUNT).concat(OUT)) {
      this.make(call, right, args.with(out, at))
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
  /** The second try of a message that has gone, or has come, in part. */
  private inParts(call: string): void {
    this.apart.value = 1
    this.behind = BYTES / 2
    for (const address of this.all(call, this.rightsOf(call)[0]!))
      if (this.done !== 0) this.errors.push(`${address}: nobody asks what is done already`)
    this.behind = 0
    this.apart.value = 0
  }
  /** A list in two steps. When the disk can't bring the second one, the program hears that, and not how many bytes it has so far. */
  private inSteps(call: string): string {
    const right = this.rightsOf(call)[0]!
    const { args } = right
    const out = args.length - 1
    const list = (at: number): number | undefined =>
      this.make(call, right, args.with(out - 1, SOME_NAMES).with(out, at))
    this.now = `${call}: argument ${out} after two steps`
    this.view.setUint32(OUT, 0, true)
    for (const at of addressesFor(BYTES_OF_COUNT).concat(OUT)) list(at)
    if (this.view.getUint32(OUT, true) !== BYTES) this.errors.push(`${call} loses its first names`)
    this.view.setUint32(OUT, 0, true)
    this.isCutShort = true
    const errno = list(OUT)
    this.isCutShort = false
    if (errno !== Errno.IO || this.view.getUint32(OUT, true) !== 0)
      this.errors.push(`${call} says ${errno} when the disk can't bring the rest`)
    return this.now
  }
  /** A read of one piece that is empty. It asks the file all the same. */
  private emptied(call: string): string {
    const right = this.rightsOf(call)[0]!
    const { args } = right
    const out = args.length - 1
    this.now = `${call}: argument ${out} when it reads nothing`
    this.way = EMPTY_FIRST
    this.view.setUint32(OUT, BYTES, true)
    for (const at of addressesFor(BYTES_OF_COUNT).concat(OUT))
      this.make(call, right, args.with(out - 1, 1).with(out, at))
    if (this.view.getUint32(OUT, true) !== 0)
      this.errors.push(`${call} does not say that it read 0`)
    return this.now
  }
  /** A call that gets the lock only for its second try. The module takes the paths from the program once more for that. */
  private triedAgain(call: string): void {
    const texts = SHAPES.get(call)!.parts.filter(({ kind }) => kind === Kind.Input)
    let { args } = this.rightsOf(call)[0]!
    for (const { at, count } of texts) args = args.with(at, THIRD).with(count, THROUGH_PROC.length)
    const before = (): void => void this.path(THIRD, THROUGH_PROC)
    this.isInTheWay = true
    for (const address of this.all(call, { args, before }))
      if (!this.hasWaited) this.errors.push(`${address}: the call does not wait for the lock`)
    this.isInTheWay = false
  }
  /**
   * A call that has to empty a file which is mapped. The module takes the path once more when it has the part. The kernel knows that
   * nobody has it, so it says the same again. That passes for a need of the disk, which brings nothing: the call ends with EIO, and the
   * file stays as it is.
   */
  private withPart(call: string): void {
    const { parts } = SHAPES.get(call)!
    const { at, count } = parts.find(({ kind }) => kind === Kind.Input)!
    // The size, or the flags.
    const empties = call === TRUNCATE ? 0n : Open.TRUNC
    const args = this.rightsOf(call)[0]!
      .args.with(at, THIRD)
      .with(count, SHARED.length)
      .with(count + 1, empties)
    const before = (): void => void this.path(THIRD, SHARED)
    this.isMapped = true
    for (const address of this.all(call, { args, before, fails: Errno.IO }))
      // The module ends with EIO by itself when the kernel turns it down, and then it may not have looked at the path once more.
      if (!this.asksAfterPart)
        this.errors.push(`${address}: the call does not take the part and then ask the disk`)
    this.isMapped = false
  }
  /** A write that goes on only when the room in front of it is ready. The module looks at its list once more for that. */
  private *behindGap(call: string): Generator<string> {
    const right = this.rightsOf(call)[0]!
    for (const way of GAP_WAYS)
      for (const gap of way.hasPages ? [Gap.First] : [Gap.First, Gap.Later]) {
        this.way = way
        this.gap = gap
        yield* this.all(call, right)
        yield* this.pieces(call, right)
        this.make(call, right)
        if (this.hasGap || this.isCut) this.errors.push(`${call} gets no room ready`)
      }
    this.gap = Gap.None
  }
  private rightsOf(call: string): readonly Right[] {
    return [this.rights[call] ?? []].flat()
  }
  private *inAllWays(call: string, right: Right): Generator<string> {
    const isMove = MOVES.includes(call)
    for (const way of isMove ? WAYS : [SHORT_WAY]) {
      this.way = way
      yield* this.all(call, right)
      if (isMove) yield* this.pieces(call, right)
    }
  }
  sweep(): Seen {
    const calls = Object.keys(this.exports).filter((name) =>
      SHAPES.get(name)?.parts.some(({ kind }) => kind !== Kind.I32 && kind !== Kind.I64),
    )
    const addresses = new Set<string>()
    for (const call of calls) {
      if (!this.rights[call]) this.errors.push(`nobody has said how ${call} is made`)
      for (const right of this.rightsOf(call))
        for (const address of this.inAllWays(call, right)) addresses.add(address)
    }
    for (const way of [EMPTY_FIRST, SHORT_WAY]) {
      this.way = way
      for (const call of MOVES) this.goneOn(call, this.rightsOf(call)[0]!)
    }
    for (const call of WRITES) addresses.add(this.saved(call))
    for (const call of MESSAGES) this.inParts(call)
    for (const call of WRITES) for (const address of this.behindGap(call)) addresses.add(address)
    addresses.add(this.inSteps(LIST_NAMES))
    addresses.add(this.emptied(READ))
    this.way = SHORT_WAY
    for (const call of EMPTIES) this.withPart(call)
    mountProc(this.h.world.root)
    for (const call of calls.filter(goesByPath)) this.triedAgain(call)
    for (const call of this.undone) this.errors.push(`${call}: its answer is copied over`)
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
    f.equal("addresses that nobody has caught", missed.join("; "), but.toSorted().join("; "))
  }
const cases: Cases = {
  "no address leads out of the room": async (f) => {
    const { strays, unreached, addresses, errors } = await seenWith(LIMIT)
    f.isTrue(`only ${addresses.length} addresses`, addresses.length > MOVES.length)
    for (const [call, stray] of strays) f.wrong.push(`${call}: ${stray}`)
    for (const site of unreached) f.wrong.push(`no call reached ${site}`)
    for (const error of errors.slice(0, 10)) f.wrong.push(error)
  },
  "without the limit": isCaught("at as u64 + bytes as u64 <= u64::MAX"),
  "with a limit whose sum wraps": isCaught("at.wrapping_add(bytes) <= WINDOW_BYTES"),
  // The last bytes of these times, and of what a `poll` asks and hears, mean nothing, and nobody goes there.
  "with a limit of one byte more": isCaught("at as u64 + bytes as u64 <= WINDOW_BYTES as u64 + 1", [
    `${PROC}.clock_nanosleep: argument 2`,
    `${PROC}.clock_nanosleep: argument 3`,
    `${PROC}.ppoll: argument 0`,
    `${PROC}.ppoll: argument 1`,
    `${PROC}.sigtimedwait: argument 3`,
    `${PROC}.timerfd_settime: argument 2`,
    `${WASI}.poll_oneoff: argument 0`,
    `${WASI}.poll_oneoff: argument 1`,
  ]),
}
await chooseCore(process.env.LAB_CORE, coreFile)
await runCases(cases, () => false)
