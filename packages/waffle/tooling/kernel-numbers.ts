/**
 * The numbers that the kernel's core in Rust shares with TypeScript. Each is written down once, in the TypeScript file that
 * this list imports. `kernel-tables.ts` makes the Rust from it.
 *
 * A number belongs here when both languages need it in the end:
 * - it says where something is in the shared tables, or what stands there,
 * - a program passes it or gets it, or finds it in its memory,
 * - the module and the JavaScript around it say it to each other.
 *
 * A number that only the core uses, such as how often it tries something, stays in Rust.
 */
import { DNS_PORT } from "../browser/net/net-constants.ts"
import { RebootCommand } from "../core/control/boot-types.ts"
import {
  AREA,
  ASKED,
  FREE_ROWS,
  GIVEN_NAME,
  KEPT,
  LEFT,
  OUTSIDE_FACTS,
  PAGES_EXPECTED,
  PAGES_GONE,
  PROGRAM,
  TAKEN_PART,
  WANTED_NAME,
} from "../kernel/core/area.ts"
import { FACTS, FactsHave, FactsText } from "../kernel/core/facts.ts"
import { LONG_TIME, LongTime } from "../kernel/core/long-times.ts"
import { Making, MakingHow, ORDER } from "../kernel/core/making.ts"
import * as groups from "../kernel/core/memory-groups.ts"
import * as lane from "../kernel/lane/layout.ts"
import { ALWAYS, SHAPES } from "../kernel/lane/shapes.ts"
import {
  ActsAs,
  Answer,
  BrokenWord,
  Caller,
  Claimed,
  DiskList,
  FolderFile,
  GoesOn,
  JobFor,
  Leaving,
  NEEDS_MORE,
  NO_TICKET,
  OpenHas,
  OpenHow,
  PageErrno,
  PathHow,
  PipeEnds,
  Shown,
  SocketFacts,
  SpawnHow,
  Step,
  TakenOver,
  WaitHow,
  Wants,
} from "../kernel/core/shared-numbers.ts"
import {
  EVERYBODY,
  FROM_THREAD,
  LIBC_CANCEL,
  SPACE_CHILD_STOP,
  SPACE_CHILD_WAIT,
} from "../kernel/core-ts/combined/calls.ts"
import {
  DupFlag,
  FOLLOW,
  MASK_BYTES,
  NO_DISPATCH,
  STAT_BYTES,
  StatHas,
} from "../kernel/core-ts/combined/core/five.ts"
import { Device, FileSystem } from "../kernel/core-ts/combined/devices.ts"
import { CONTINUED, SENT, STOPPED } from "../kernel/core-ts/combined/kernel/child-status.ts"
import { INIT_PID, Over } from "../kernel/core-ts/combined/kernel/first.ts"
import {
  Disposition,
  MaskChange,
  MODULE_TAG,
  Ready,
  WaitEvent,
  WaitFor,
  WaitResult,
} from "../kernel/core-ts/combined/kernel/kernel.ts"
import * as kernel from "../kernel/core-ts/combined/kernel/layout.ts"
import { FIRST_PROCESS_LOAD } from "../kernel/core-ts/combined/kernel/memory.ts"
import * as regions from "../kernel/core/regions.ts"
import * as store from "../kernel/core-ts/files/src/shared/layout.ts"
import {
  Record as LogRecord,
  Saved,
  SavedName,
} from "../kernel/core-ts/files/src/shared/records.ts"
import { May } from "../kernel/core-ts/files/src/shared/lookup.ts"
import { Mix } from "../kernel/core-ts/files/src/shared/name-hash.ts"
import { Change } from "../kernel/core-ts/files/src/shared/witness.ts"
import {
  Errno as StoreErrno,
  FileType,
  OpenFlag,
  ROOT_INO,
  SOURCE_WORDS,
} from "../kernel/core-ts/files/src/store.ts"
import { C as Command } from "../kernel/core-ts/late/commands.ts"
import { Entry as ProcEntry, ENTRIES } from "../kernel/core-ts/late/proc.ts"
import { Kind } from "../kernel/core-ts/terminals/kernel/kinds.ts"
import {
  EVENT_BYTES,
  Flag,
  TIMER_BYTES,
  TimerClockName,
  TimerFlag,
} from "../kernel/core-ts/terminals/event-calls.ts"
import { Ctl, EpollBit } from "../kernel/core-ts/terminals/kernel/epoll.ts"
import { SIGNAL_RECORD, SignalRecord } from "../kernel/core-ts/terminals/kernel/events.ts"
import { Flow, L as Line, RINGS } from "../kernel/core-ts/terminals/kernel/line.ts"
import { LockErrno, LockKind, LockMode } from "../kernel/core-ts/terminals/kernel/locks.ts"
import * as rows from "../kernel/core-ts/terminals/kernel/rows.ts"
import {
  Domain,
  NetErrno,
  Option as SocketMark,
  Shut,
  SocketState,
  SocketType,
} from "../kernel/core-ts/terminals/kernel/sockets.ts"
import {
  Cc,
  CC_BYTE,
  defaultTermios,
  DISABLED,
  FlowCall,
  Flush,
  Iflag,
  Ioctl,
  Lflag,
  Oflag,
  PtyFlag,
  TermiosWord,
} from "../kernel/core-ts/terminals/kernel/termios.ts"
import {
  Master,
  PTY_MAJOR,
  TtyCall,
  Y as TerminalMore,
} from "../kernel/core-ts/terminals/kernel/tty.ts"
import { PTMX } from "../kernel/core-ts/terminals/terminal-calls.ts"
import {
  ALL_CHANGES,
  Bit as WatchBit,
  BlockHead,
  Event as Notice,
  EVENTS_TAG,
  InotifyState,
  LONGEST_PATH,
  MOST_BLOCKS,
  NAME_UNIT,
  ROWS_TAG,
} from "../kernel/core-ts/terminals/kernel/watches.ts"
import { HANGUP, RDHUP_MARK, REVENTS_MARK, REVENTS_SHIFT, Sub } from "../kernel/abi/poll-wire.ts"
import * as socketWire from "../kernel/abi/socket-wire.ts"
import * as wire from "../kernel/abi/wire.ts"
import { CONSOLE, CONSOLE_TERMINAL } from "../kernel/devices/number.ts"

/** The type that the constants have in Rust. */
export enum RustType {
  /** An address or a size in bytes. */
  U32 = "u32",
  /** What stands in a word. */
  I32 = "i32",
  /** One of several, and never two at once. It becomes an enum, so that a `match` in Rust has to name each. */
  ENUM = "enum",
}
/** One module of constants in Rust, or one enum. */
export interface Numbers {
  readonly name: string
  readonly type: RustType
  /** What each number is multiplied with. */
  readonly scale: number
  readonly values: Readonly<Record<string, unknown>>
  /** They keep the names that C has for them, such as `ENOENT`. */
  readonly hasNamesOfC?: boolean
  /** Only for the words of a row. Any other two names for one word stop the build. */
  readonly shared?: readonly SharedWord[]
}
/** The names of one word that means something else in another kind of row, or at another time. */
type SharedWord = readonly [string, string, ...string[]]
const WORD_BYTES = 4

/** The words of a row. In Rust they are bytes from where the row begins, so that no address is ever multiplied there. */
const fields = (name: string, words: object, shared: readonly SharedWord[] = []): Numbers => ({
  name,
  type: RustType.U32,
  scale: WORD_BYTES,
  values: { ...words },
  shared,
})
/** Everything else: states, flags, errnos, counts and numbers of words. */
const values = (name: string, all: object): Numbers => ({
  name,
  type: RustType.I32,
  scale: 1,
  values: { ...all },
})
const unsigned = (name: string, all: object): Numbers => ({
  name,
  type: RustType.U32,
  scale: 1,
  values: { ...all },
})
/** The states or kinds of something. Flags that can be there together are `values`. */
const states = (name: string, all: object): Numbers => ({
  name,
  type: RustType.ENUM,
  scale: 1,
  values: { ...all },
})
/**
 * Every errno that a program can get, with the names that C has for them. Each part of the kernel says which ones it has. Of two
 * names for one number, such as those for "not supported", the first counts.
 */
function errnos(): Readonly<Record<string, unknown>> {
  const parts = [kernel.Errno, StoreErrno, LockErrno, NetErrno, PageErrno].flatMap((part) =>
    Object.entries(part).filter(([, value]) => typeof value === "number"),
  )
  const named = Object.entries(wire).filter(([name]) => /^E[A-Z\d]+$/.test(name))
  const all = named.concat(parts.map(([name, value]) => [`E${name}`, value]))
  const byNumber = new Map(all.toReversed().map(([name, value]) => [Number(value), name]))
  const sorted = Array.from(byNumber).toSorted(([a], [b]) => a - b)
  return Object.fromEntries(sorted.map(([value, name]) => [name, value]))
}
const withoutErrnos = (
  all: Readonly<Record<string, unknown>>,
): Readonly<Record<string, unknown>> => {
  const names = errnos()
  return Object.fromEntries(Object.entries(all).filter(([name]) => !(name in names)))
}
/**
 * Every kind that an open file can have. The kernel and the modules beside it have a list each, and both have a terminal. The one
 * with a line discipline is `Tty`.
 */
function kindsOfFiles(): Readonly<Record<string, unknown>> {
  const { TERMINAL: Tty, ...others } = Kind
  const beside = Object.entries(others)
    .filter(([, value]) => typeof value === "number")
    .map(([name, value]) => [name.charAt(0) + name.slice(1).toLowerCase(), value])
  return { ...kernel.FileKind, Tty, ...Object.fromEntries(beside) }
}
/** What a `poll` can be about, without the sizes of its records. */
function subscriptions(): Readonly<Record<string, unknown>> {
  const { CLOCK, FD_READ, FD_WRITE, FD_STATE, FD_RDHUP } = Sub
  return { CLOCK, FD_READ, FD_WRITE, FD_STATE, FD_RDHUP }
}
/** What a file of `/proc` is about. `Self` is a word of Rust. */
function entriesOfProc(): Readonly<Record<string, unknown>> {
  const { SELF, ...others } = ProcEntry
  return { ...others, OWN: SELF }
}
/** The whole numbers of a file. Its enums have modules of their own, and shares of a size stay with whoever chooses the sizes. */
const constantsOf = (file: object): Readonly<Record<string, unknown>> =>
  Object.fromEntries(Object.entries(file).filter(([, value]) => Number.isInteger(value)))

const newTermios = Array.from(defaultTermios(), (word, index) => [`WORD_${index}`, word] as const)

const processes: readonly Numbers[] = [
  fields("global", { ...kernel.G, ...groups.GroupsHead }),
  fields("proc", { ...kernel.P, ...groups.MemberField }),
  fields("file", kernel.F, [
    ["Aux", "Uid"],
    ["Own", "Gid"],
  ]),
  fields("pipe", kernel.I),
  fields("worker", kernel.W),
  fields("memory", kernel.M),
  fields("command", Command),
  states("ProcEntry", entriesOfProc()),
  values("proc_file", { ENTRIES }),
  states("Job", kernel.Job),
  states("ProcessState", kernel.ProcState),
  states("WorkerState", kernel.WorkerState),
  values("knows", kernel.Knows),
  states("Futex", kernel.Futex),
  states("WaitResult", WaitResult),
  states("ChildNews", kernel.ChildNews),
  states("MemoryState", kernel.MemoryState),
  states("WaitFor", WaitFor),
  values("wait_event", WaitEvent),
  values("child_status", { STOPPED, CONTINUED, SENT }),
  states("MaskChange", MaskChange),
  states("Disposition", Disposition),
  states("Over", Over),
  states("LongTime", LongTime),
  unsigned("long_time", LONG_TIME),
  unsigned("reboot_command", RebootCommand),
  states("FileKind", kindsOfFiles()),
  values("access", kernel.Access),
  values("ready", Ready),
  values("signal", kernel.Signal),
  values("kept_rows", kernel.Kept),
  values("kernel", { ...constantsOf(kernel), EVERYBODY, INIT_PID, MODULE_TAG }),
  states("GroupRowKind", groups.GroupRowKind),
  fields("group_row", groups.GroupRow, groups.SHARED_GROUP_WORDS),
  states("Pinned", groups.Pinned),
  values("group", constantsOf(groups)),
]
const files: readonly Numbers[] = [
  fields("head", store.Head),
  fields("inode", store.InodeField, [
    ["FIRST", "CONTENTS"],
    ["PARENT", "AUX"],
    ["COUNT", "NAMED"],
    ["FLOCK", "NEXT_DYING"],
    ["DIRECT", "ABSENT"],
  ]),
  fields("dentry", store.DentryField),
  fields("overflow", store.OverflowField),
  fields("handle", store.HandleField),
  fields("page", store.PageField),
  fields("load", store.LoadField),
  fields("ask", store.AskField),
  fields("mount", store.MountField),
  states("LoadState", store.LoadState),
  states("MountState", store.MountState),
  values("page_state", store.PageState),
  values("map_page", store.MapPage),
  values("dentry_flag", store.DentryFlag),
  states("DiskState", store.DiskState),
  states("Durable", store.Durable),
  states("FileType", FileType),
  // What the log and the tree on the disk say.
  unsigned("log_record", LogRecord),
  fields("saved", Saved, [
    ["PARENT", "CONTENTS"],
    ["COUNT", "SIZE_HIGH"],
  ]),
  fields("saved_name", SavedName),
  values("open_flag", OpenFlag),
  values("mode_flag", store.ModeFlag),
  values("may", May),
  values("told", Change),
  unsigned("name_hash", Mix),
  values("store", {
    ...constantsOf(store),
    PAGE_BYTES: store.PAGE,
    /** All files in memory together may have one of so many parts of the pages. */
    MEMORY_PARTS: 1 / store.MEMORY_SHARE,
    ROOT_INO,
    SOURCE_WORDS,
    FIRST_PROCESS_LOAD,
  }),
]
const features: readonly Numbers[] = [
  // One row, in two files: what a page sees of it, and the rest.
  fields("terminal", { ...kernel.T, ...TerminalMore }),
  // The first is how many words there are before the second.
  fields("terminal_line", Line, [["STATE_WORDS", "RawHead"]]),
  fields("termios", TermiosWord),
  values("control_character", Cc),
  values("input_flag", Iflag),
  values("output_flag", Oflag),
  values("local_flag", Lflag),
  // The words of the settings that a terminal begins with.
  values("new_termios", Object.fromEntries(newTermios)),
  unsigned("terminal_call", TtyCall),
  states("Flush", Flush),
  states("FlowCall", FlowCall),
  states("Flow", Flow),
  unsigned("ring", RINGS),
  values("pty_flag", PtyFlag),
  values("pty", { PTMX, PTY_MAJOR, CC_BYTE, DISABLED }),
  unsigned("ioctl", Ioctl),
  states("Master", Master),
  fields("event", rows.Event),
  fields("timer", rows.Timer),
  fields("signal_file", rows.SignalFile),
  fields("epoll", rows.Epoll),
  fields("watch", rows.Watch),
  fields("link", rows.Link),
  values("epoll_bit", EpollBit),
  states("EpollControl", Ctl),
  fields("socket", rows.Socket),
  fields("network", rows.Network),
  fields("datagram", rows.Datagram),
  fields("lock", rows.Lock),
  fields("lock_wait", rows.LockWait),
  fields("fifo", rows.Fifo),
  fields("inotify", rows.Inotify),
  fields("file_watch", rows.FileWatch),
  fields("watching", rows.Watching),
  fields("notice", Notice),
  fields("notice_block", BlockHead),
  values("watch_bit", { ...WatchBit, CHANGES: ALL_CHANGES }),
  values("notices", { NAME_UNIT, MOST_BLOCKS, LONGEST_PATH, EVENTS_TAG, ROWS_TAG }),
  fields("app", rows.App),
  fields("process_file", rows.ProcessFile),
  states("SocketState", SocketState),
  states("SocketType", SocketType),
  states("Domain", Domain),
  values("socket_mark", SocketMark),
  values("shut", Shut),
  states("LockKind", LockKind),
  states("LockMode", LockMode),
  states("InotifyState", InotifyState),
  states("Life", rows.Life),
  values("feature", constantsOf(rows)),
  values("region", constantsOf(regions)),
  states("Device", Device),
  values("terminal_device", { PTY_MAJOR, CONSOLE }),
  unsigned("terminal_number", { CONSOLE: CONSOLE_TERMINAL }),
  values("file_system", FileSystem),
]
/** What programs say, and what they are told. */
const program: readonly Numbers[] = [
  { ...states("Errno", errnos()), hasNamesOfC: true },
  values("open", wire.Open),
  values("fd_flag", wire.FdFlag),
  values("dup_flag", DupFlag),
  values("stat_has", StatHas),
  values("resource", wire.Resource),
  values("wait_option", wire.WaitOption),
  states("WaitId", wire.WaitId),
  states("ChildCode", wire.ChildCode),
  states("Whence", wire.Whence),
  states("Clock", wire.Clock),
  values("set_time", wire.SetTime),
  unsigned("mode_bit", wire.ModeBit),
  values("signal_mode", {
    ...wire.SignalMode,
    NO_CHILD_STOP: SPACE_CHILD_STOP,
    NO_CHILD_WAIT: SPACE_CHILD_WAIT,
  }),
  states("Subscription", subscriptions()),
  values("poll", {
    SUBSCRIPTION_BYTES: Sub.BYTES,
    EVENT_BYTES: Sub.EVENT_BYTES,
    REVENTS_MARK,
    REVENTS_SHIFT,
    RDHUP_MARK,
    HANGUP,
  }),
  values("object_flag", Flag),
  values("timer_flag", TimerFlag),
  states("TimerClockName", TimerClockName),
  unsigned("signal_record", { ...SignalRecord, BYTES: SIGNAL_RECORD }),
  unsigned("record", { EVENT_BYTES, TIMER_BYTES }),
  values("socket_flag", socketWire.TypeFlag),
  values("message", socketWire.Message),
  states("Protocol", socketWire.Protocol),
  states("OptionLevel", socketWire.OptionLevel),
  states("SocketOption", socketWire.SocketOption),
  values("socket_wire", { ...constantsOf(socketWire), DNS_PORT }),
  values("wire", {
    ...withoutErrnos(constantsOf(wire)),
    FOLLOW,
    STAT_BYTES,
    MASK_BYTES,
    NO_DISPATCH,
    LIBC_CANCEL,
    FROM_THREAD,
  }),
]
/** Where the core can find the tables broken. The page says these names, see `placeNames`, so the module has no text. */
export const PLACES = {
  EntryWithoutChild: 1,
  EntryWithoutParent: 2,
  InvalidOpenFileKind: 3,
  FileWithoutHandle: 4,
  HandleWithoutNode: 5,
  InodeOfWrongType: 6,
  InvalidProcSubject: 7,
  UnreadableInode: 8,
  HandleWithWrongNode: 9,
  InodeWithoutSource: 10,
  TornPath: 11,
  DirectoryWithoutParent: 12,
  DirectoryWithoutName: 13,
  MountWithoutDirectory: 14,
  SocketWithoutPipe: 15,
  EntryOutsideItsChain: 16,
  TextWithoutPiece: 17,
  FreeRowsMissing: 18,
  FreePagesMissing: 19,
  PageWithoutInode: 20,
  PageOutsideItsFile: 21,
  PageNotFrozen: 22,
  ThreadOutsideItsProcess: 23,
  WaitListOutsideTables: 24,
  WatchWithoutBlock: 25,
  HeldPagesMissing: 26,
} as const

const core: readonly Numbers[] = [
  states("Place", PLACES),
  unsigned("broken", BrokenWord),
  values("answer", Answer),
  unsigned("caller", Caller),
  unsigned("step", Step),
  unsigned("moved", { NEEDS_MORE }),
  values("open_how", OpenHow),
  unsigned("open_has", OpenHas),
  unsigned("spawn_how", SpawnHow),
  values("job_for", JobFor),
  unsigned("claimed", Claimed),
  unsigned("pipe_ends", PipeEnds),
  values("wait_how", WaitHow),
  values("taken_over", TakenOver),
  fields("shown", Shown),
  fields("socket_facts", SocketFacts),
  states("ActsAs", ActsAs),
  unsigned("path_how", PathHow),
  unsigned("folder_file", FolderFile),
  values("ticket", { NO_TICKET }),
  values("goes_on", GoesOn),
  states("Making", Making),
  unsigned("making_how", MakingHow),
  fields("order", ORDER, [["FILE_SIZE", "UID"]]),
  unsigned("area", AREA),
  unsigned("lane", { WINDOW_BYTES: lane.WINDOW_BYTES }),
  fields("kept", KEPT),
  states("Wants", Wants),
  fields("wanted", WANTED_NAME),
  fields("asked", ASKED),
  fields("left", LEFT),
  fields("outside_facts", OUTSIDE_FACTS),
  fields("program", PROGRAM),
  fields("facts", FACTS),
  unsigned("facts_have", FactsHave),
  states("FactsText", FactsText),
  fields("taken_part", TAKEN_PART),
  fields("pages_gone", PAGES_GONE),
  fields("pages_expected", PAGES_EXPECTED),
  fields("free_rows", FREE_ROWS),
  fields("given_name", GIVEN_NAME),
  unsigned("disk_list", DiskList),
  states("Leaving", Leaving),
]

export const NUMBERS: readonly Numbers[] = processes.concat(files, features, program, core)
/**
 * What a program behind a lane and the Worker that answers it say to each other. Rust needs none of it, but their scripts have to be
 * from the same build too. So it counts for the version.
 */
export const BEHIND_LANES: readonly unknown[] = [lane, ALWAYS, Array.from(SHAPES)]
