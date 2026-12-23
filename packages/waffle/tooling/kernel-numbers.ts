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
import { AREA, KEPT } from "../kernel/core/area.ts"
import { Answer, Caller, Step } from "../kernel/core/shared-numbers.ts"
import { LIBC_CANCEL } from "../kernel/core-ts/combined/calls.ts"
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
import * as regions from "../kernel/core-ts/combined/kernel/regions.ts"
import * as store from "../kernel/core-ts/files/src/shared/layout.ts"
import { May } from "../kernel/core-ts/files/src/shared/lookup.ts"
import { Mix } from "../kernel/core-ts/files/src/shared/name-hash.ts"
import { Change } from "../kernel/core-ts/files/src/shared/witness.ts"
import {
  FileType,
  OpenFlag,
  ROOT_INO,
  Errno as StoreErrno,
} from "../kernel/core-ts/files/src/store.ts"
import { C as Command } from "../kernel/core-ts/late/commands.ts"
import { L as Line } from "../kernel/core-ts/terminals/kernel/line.ts"
import { LockErrno, LockKind, LockMode } from "../kernel/core-ts/terminals/kernel/locks.ts"
import * as rows from "../kernel/core-ts/terminals/kernel/rows.ts"
import {
  NetErrno,
  Shut,
  SocketState,
  SocketType,
} from "../kernel/core-ts/terminals/kernel/sockets.ts"
import { Cc, Ioctl, TermiosWord } from "../kernel/core-ts/terminals/kernel/termios.ts"
import { Master, Y as TerminalMore } from "../kernel/core-ts/terminals/kernel/tty.ts"
import { InotifyState } from "../kernel/core-ts/terminals/kernel/watches.ts"
import * as wire from "../kernel/abi/wire.ts"

/** The type that the constants have in Rust. */
export enum RustType {
  /** An address or a size in bytes. */
  U32 = "u32",
  /** What stands in a word. */
  I32 = "i32",
}
/** One module of constants in Rust. */
export interface Numbers {
  readonly name: string
  readonly type: RustType
  /** What each number is multiplied with. */
  readonly scale: number
  readonly values: Readonly<Record<string, unknown>>
}
const WORD_BYTES = 4

/** The words of a row. In Rust they are bytes from where the row begins, so that no address is ever multiplied there. */
const fields = (name: string, words: object): Numbers => ({
  name,
  type: RustType.U32,
  scale: WORD_BYTES,
  values: { ...words },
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
/** The whole numbers of a file. Its enums have modules of their own, and shares of a size stay with whoever chooses the sizes. */
const constantsOf = (file: object): Readonly<Record<string, unknown>> =>
  Object.fromEntries(Object.entries(file).filter(([, value]) => Number.isInteger(value)))

const processes: readonly Numbers[] = [
  fields("global", kernel.G),
  fields("proc", kernel.P),
  fields("file", kernel.F),
  fields("pipe", kernel.I),
  fields("worker", kernel.W),
  fields("memory", kernel.M),
  fields("command", Command),
  values("job", kernel.Job),
  values("state", kernel.ProcState),
  values("worker_state", kernel.WorkerState),
  values("knows", kernel.Knows),
  values("futex", kernel.Futex),
  values("wait_result", WaitResult),
  values("news", kernel.ChildNews),
  values("memory_state", kernel.MemoryState),
  values("wait_for", WaitFor),
  values("wait_event", WaitEvent),
  values("child_status", { STOPPED, CONTINUED, SENT }),
  values("mask_change", MaskChange),
  values("disposition", Disposition),
  values("over", Over),
  values("file_kind", kernel.FileKind),
  values("access", kernel.Access),
  values("ready", Ready),
  values("kernel_errno", kernel.Errno),
  values("signal", kernel.Signal),
  values("kept_rows", kernel.Kept),
  values("kernel", { ...constantsOf(kernel), INIT_PID, MODULE_TAG }),
]
const files: readonly Numbers[] = [
  fields("head", store.Head),
  fields("inode", store.InodeField),
  fields("dentry", store.DentryField),
  fields("overflow", store.OverflowField),
  fields("handle", store.HandleField),
  fields("page", store.PageField),
  fields("load", store.LoadField),
  fields("mount", store.MountField),
  values("load_state", store.LoadState),
  values("mount_state", store.MountState),
  values("page_state", store.PageState),
  values("map_page", store.MapPage),
  values("dentry_flag", store.DentryFlag),
  values("disk_state", store.DiskState),
  values("file_type", FileType),
  values("open_flag", OpenFlag),
  values("store_errno", StoreErrno),
  values("mode_flag", store.ModeFlag),
  values("may", May),
  values("told", Change),
  unsigned("name_hash", Mix),
  values("store", {
    ...constantsOf(store),
    PAGE_BYTES: store.PAGE,
    ROOT_INO,
    FIRST_PROCESS_LOAD,
  }),
]
const features: readonly Numbers[] = [
  // One row, in two files: what a page sees of it, and the rest.
  fields("terminal", { ...kernel.T, ...TerminalMore }),
  fields("terminal_line", Line),
  fields("termios", TermiosWord),
  values("control_character", Cc),
  unsigned("ioctl", Ioctl),
  values("master", Master),
  fields("event", rows.Event),
  fields("timer", rows.Timer),
  fields("signal_file", rows.SignalFile),
  fields("epoll", rows.Epoll),
  fields("watch", rows.Watch),
  fields("link", rows.Link),
  fields("socket", rows.Socket),
  fields("network", rows.Network),
  fields("lock", rows.Lock),
  fields("lock_wait", rows.LockWait),
  fields("fifo", rows.Fifo),
  fields("inotify", rows.Inotify),
  fields("file_watch", rows.FileWatch),
  fields("watching", rows.Watching),
  values("socket_state", SocketState),
  values("socket_type", SocketType),
  values("shut", Shut),
  values("net_errno", NetErrno),
  values("lock_kind", LockKind),
  values("lock_mode", LockMode),
  values("lock_errno", LockErrno),
  values("inotify_state", InotifyState),
  values("feature", constantsOf(rows)),
  values("region", constantsOf(regions)),
  values("device", Device),
  values("file_system", FileSystem),
]
/** What programs say, and what they are told. */
const program: readonly Numbers[] = [
  values("open", wire.Open),
  values("fd_flag", wire.FdFlag),
  values("dup_flag", DupFlag),
  values("stat_has", StatHas),
  values("wait_option", wire.WaitOption),
  values("wait_id", wire.WaitId),
  values("child_code", wire.ChildCode),
  values("whence", wire.Whence),
  values("set_time", wire.SetTime),
  values("signal_mode", wire.SignalMode),
  values("wire", {
    ...constantsOf(wire),
    FOLLOW,
    STAT_BYTES,
    MASK_BYTES,
    NO_DISPATCH,
    LIBC_CANCEL,
  }),
]
const core: readonly Numbers[] = [
  values("answer", Answer),
  unsigned("caller", Caller),
  unsigned("step", Step),
  unsigned("area", AREA),
  fields("kept", KEPT),
]

export const NUMBERS: readonly Numbers[] = processes.concat(files, features, program, core)
