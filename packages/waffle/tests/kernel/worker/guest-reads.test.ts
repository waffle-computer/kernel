/**
 * Each call with the arguments that a program gives it, each at a place of its own. What it is given to read, it reads once, and it
 * answers the same when a second thread changes all that has been read. Lists, polls and waits for a word look twice, and each of them has a
 * test of its own.
 */
import { afterAll, expect, test } from "bun:test"
import { BLOCK } from "../../../kernel/abi/calls.ts"
import { timeOf } from "../../../kernel/abi/clocks.ts"
import { FOLLOW, STAT_BYTES } from "../../../kernel/abi/file-calls.ts"
import { Sub } from "../../../kernel/abi/poll-wire.ts"
import { processors } from "../../../kernel/abi/processors.ts"
import { OptionLevel, SocketOption } from "../../../kernel/abi/socket-wire.ts"
import {
  Clock,
  EFAULT,
  EINVAL,
  KERNEL_RELEASE,
  Resource,
  RIGHT_READ,
  SetTime,
  WaitId,
  WaitOption,
  Whence,
} from "../../../kernel/abi/wire.ts"
import { MORE } from "../../../kernel/calls/more-imports.ts"
import { LANES_FILE } from "../../../kernel/core/source.ts"
import { Kind, SHAPES } from "../../../kernel/lane/shapes.ts"
import { Ctl } from "../../../kernel/tables/events.ts"
import { LockMode } from "../../../kernel/tables/file-locks.ts"
import { Access, Errno, FD_PREOPEN, P, PROC_BASE } from "../../../kernel/tables/layout.ts"
import { MaskChange, Ready } from "../../../kernel/tables/process.ts"
import { Domain, SocketType } from "../../../kernel/tables/sockets.ts"
import { Ioctl, PtyFlag } from "../../../kernel/tables/termios.ts"
import { Command } from "../core/added.ts"
import { buildOf, Core } from "../core/builds.ts"
import { coreFile, isInRust } from "../core/files.ts"
import { type Asked, putQuestions, toRead, toWrite } from "../core/polling.ts"
import { inet } from "../core/socket-steps.ts"
import { chooseForFile } from "../scene.ts"
import { AT_CWD, broken, makeWorld, type World } from "../world.ts"
import {
  type Args,
  type Arguments,
  By,
  type Field,
  type Given,
  GuestReads,
  isUntouched,
  LaneReads,
  type Options,
  type Outcome,
  type Part,
  Role,
} from "./guest-reads.ts"

const core = await chooseForFile(afterAll)
/** With the core in TypeScript nothing runs beside a program, so there is nothing to watch. */
const inRust = test.skipIf(!isInRust())

const WASI = "wasi_snapshot_preview1"
const [FS, PROC, NET] = ["runtime_fs", "runtime_proc", "runtime_net"]
const [STATFS_BYTES, SYSINFO_BYTES, TERMIOS_BYTES] = [88, 64, 60]
const INFO_BYTES = 24
const LOCK_BYTES = 24
const LONG = 5000
const [FILE_MODE, DIRECTORY_MODE] = [0o644, 0o755]
/** `setitimer`'s clock of the wall, and the process for `prlimit` that makes the call. */
const [REAL_TIMER, ITSELF] = [0, 0]
const PORT = 8193
/** What `clock_getres` says. */
const MILLISECOND_NS = 1_000_000n
/** A question of `runtime_proc.poll`: whether a child has begun. */
const [STARTED, ANY_CHILD] = [6, 1]
/** Bytes that a file has already, beside those that a call here moves. */
const BEFORE = new Uint8Array(3 * LONG).map((_, i) => i % 251)

/** A program, and what its calls need. */
class Scene {
  readonly world = makeWorld()
  readonly task = this.world.seat.proc
  readonly reads: GuestReads
  /** Where the arguments of the call go that the test is about. What comes before it is always done by a program beside the core. */
  readonly args: Arguments
  constructor(options?: Options, lanes?: (world: World) => LaneReads) {
    this.reads = new GuestReads(this.world, NAMES, options)
    this.lane = lanes?.(this.world)
    this.args = this.lane?.args ?? this.reads.args
  }
  readonly lane: LaneReads | undefined
  file(path = "/open/a"): number {
    const { by } = this.world
    return by.open(this.task, AT_CWD, path, true, 0, Access.Read | Access.Write, 0, 0)
  }
  folder(): number {
    return this.world.by.open(this.task, AT_CWD, "/open", true, 0, Access.Read, 0, 0)
  }
  pipe(): readonly [reads: number, writes: number] {
    return this.world.by.pipe(this.task)
  }
  /** What a call answers that has to go well. */
  must(name: string, ...args: Args): number {
    const { answer } = this.reads.look(name, args)
    if (answer < 0 || answer === BLOCK) throw new Error(`${name}: ${answer}`)
    return answer
  }
  /** The first number that it leaves at its last argument. */
  told(name: string, ...args: Args): number {
    const { args: own } = this.reads
    const out = own.output("told", 4)
    if (this.must(name, ...args, out) !== 0) throw new Error(`${name} fails`)
    return own.word(out)
  }
  socket(type: SocketType, port?: number): number {
    const fd = this.told(`${NET}.socket`, Domain.INET4, type, 0)
    if (port === undefined) return fd
    const address = inet(port)
    const at = this.reads.args.input("own address", address)
    if (this.must(`${NET}.bind`, fd, at, address.length) !== 0) throw new Error("no address")
    return fd
  }
  connection(): readonly [number, number] {
    const { args: own } = this.reads
    const out = own.output("both ends", 8)
    this.must(`${NET}.socketpair`, Domain.UNIX, SocketType.STREAM, 0, out)
    return [own.word(out), own.word(out + 4)]
  }
  listener(): number {
    const fd = this.socket(SocketType.STREAM, PORT)
    this.must(`${NET}.listen`, fd, 1)
    return fd
  }
  terminal(): number {
    return this.told(`${PROC}.tty_openpt`, PtyFlag.NOCTTY)
  }
  /** One whose other end can be opened. */
  unlocked(): number {
    const master = this.terminal()
    const lock = this.reads.args.words("own lock", 0)
    this.must(`${PROC}.tty_ioctl`, master, Ioctl.TIOCSPTLCK, lock)
    return master
  }
  settings(master: number): Uint8Array {
    const { args: own } = this.reads
    const at = own.output("own settings", TERMIOS_BYTES)
    this.must(`${PROC}.tty_ioctl`, master, Ioctl.TCGETS, at)
    return own.bytes.slice(at, at + TERMIOS_BYTES)
  }
  /** The folder that every program starts with. */
  preopened(): number {
    const { by, words } = this.world
    const fd = by.open(this.task, AT_CWD, "/", false, 0, Access.Read, 0, 0)
    words[PROC_BASE + this.task.slot * P.WORDS + P.Fds + fd]! |= FD_PREOPEN
    return fd
  }
  epoll(): number {
    return this.must(`${PROC}.epoll_create1`, 0)
  }
  timer(): number {
    return this.must(`${PROC}.timerfd_create`, Clock.MONOTONIC, 0)
  }
  // Arguments
  out(name = "result", bytes = 4): number {
    return this.args.output(name, bytes)
  }
  address(port: number): [at: number, bytes: number] {
    const bytes = inet(port)
    return [this.args.input("address", bytes), bytes.length]
  }
  /** Room for an address, and where its length is. */
  room(name = "address", bytes = 100): [at: number, length: number] {
    return [this.out(name, bytes), this.args.words(`length of ${name}`, bytes)]
  }
  bytes(length: number): [at: number, bytes: number] {
    return [this.args.payload("bytes", new Uint8Array(length).fill(0x61)), length]
  }
  /** Seconds in 64 bits and nanoseconds in 32, so many times as `struct timespec` and `struct itimerspec` have them. */
  times(name: string, ...values: readonly bigint[]): number {
    const bytes = new Uint8Array(BigInt64Array.from(values).buffer)
    const fields = values.map((_, i): Field => [i * 8, i % 2 === 0 ? 8 : 4])
    return this.args.record(name, bytes, ...fields)
  }
  asked(...asked: readonly Asked[]): number {
    const bytes = new Uint8Array(asked.length * Sub.BYTES)
    putQuestions(new DataView(bytes.buffer), 0, asked)
    // The name of a question, what it is about, and the descriptor. The rest is for clocks.
    const fields = asked.flatMap((_, i): Field[] => [
      [i * Sub.BYTES, 9],
      [i * Sub.BYTES + 16, 4],
    ])
    return this.args.record("questions", bytes, ...fields)
  }
  /** Both have an answer. */
  ready(): number {
    const [, writes] = this.pipe()
    return this.asked(toWrite(writes), toWrite(writes))
  }
}

/** What a call leaves in a place for its answer. */
type Told = (told: DataView, s: Scene) => boolean
interface Right {
  /** The function of the kernel that does the work, or `host`. */
  readonly by: string
  readonly given: (s: Scene) => Given
  readonly answer?: number
  /** Of the host, for each place by its name. No export of the module says there that somebody has done the work. */
  readonly told?: Readonly<Record<string, Told>>
}
const as = (by: string, args: (s: Scene) => Args, answer = 0): Right => ({
  by: `kernel.${by}`,
  given: (s) => ({ args: args(s) }),
  answer,
})
const ofHost = (args: (s: Scene) => Args, told: Right["told"] = {}, answer = 0): Right => ({
  by: By.HOST,
  given: (s) => ({ args: args(s) }),
  answer,
  told,
})
const isWord =
  (wanted: (s: Scene) => number): Told =>
  (told, s) =>
    told.getUint32(0, true) === wanted(s)
const nothing: Told = ({ buffer }) => isUntouched(new Uint8Array(buffer))
/** No time in this file is longer. */
const MINUTE_NS = 60_000_000_000n
const isNow: Told = (told) => {
  const [seen, now] = [told.getBigUint64(0, true), BigInt(Math.ceil(timeOf(Clock.MONOTONIC) * 1e6))]
  return seen > 0n && seen <= now && seen > now - MINUTE_NS
}
/** Bytes by chance can have the mark among them, but never so many in a row. */
const RUN = 10
const isRandom: Told = ({ buffer }) =>
  Array.from({ length: buffer.byteLength / RUN }, (_, i) =>
    new Uint8Array(buffer).subarray(i * RUN, (i + 1) * RUN),
  ).every((run) => !isUntouched(run))
const isRelease: Told = ({ buffer }) =>
  new TextDecoder().decode(buffer).startsWith(`${KERNEL_RELEASE}\0`)
/** One read or write with two pieces of `bytes` bytes each. */
const inPieces = (
  by: string,
  isWrite: boolean,
  bytes: number,
  ...place: readonly bigint[]
): Right => ({
  by: `kernel.${by}`,
  given(s) {
    const [first, second] = ["one", "two"].map((name) =>
      isWrite ? s.args.payload(name, new Uint8Array(bytes).fill(0x61)) : s.args.output(name, bytes),
    ) as [number, number]
    const list = s.args.list("list", [first, bytes], [second, bytes])
    return { args: [s.file(), list, 2, ...place, s.out()], through: [first, second] }
  },
})
const path = (s: Scene, text: string, name = "path"): [number, number] => s.args.text(name, text)

/** A call that waits has done all of its reading by then. */
const RIGHT: Readonly<Record<string, Right | readonly Right[]>> = {
  [`${WASI}.fd_fdstat_get`]: as("fdstat", (s) => [s.file(), s.out("result", 24)]),
  [`${WASI}.fd_filestat_get`]: as("fstat", (s) => [s.file(), s.out("result", 64)]),
  [`${WASI}.fd_read`]: [inPieces("read", false, 10), inPieces("read", false, LONG)],
  [`${WASI}.fd_write`]: [inPieces("write", true, 10), inPieces("write_pages", true, LONG)],
  [`${WASI}.fd_pread`]: inPieces("read_at", false, 10, 0n),
  [`${WASI}.fd_pwrite`]: inPieces("write", true, 10, 0n),
  [`${WASI}.fd_readdir`]: as("list", (s) => [s.folder(), s.out("names", 512), 512, 0n, s.out()]),
  [`${WASI}.fd_seek`]: as("seek", (s) => [s.file(), 0n, Whence.SET, s.out("result", 8)]),
  [`${WASI}.fd_tell`]: as("seek", (s) => [s.file(), s.out("result", 8)]),
  [`${WASI}.path_create_directory`]: as("mknod", (s) => [AT_CWD, ...path(s, "/open/made")]),
  [`${WASI}.path_filestat_get`]: as("stat", (s) => [
    AT_CWD,
    FOLLOW,
    ...path(s, "/etc/passwd"),
    s.out("result", 64),
  ]),
  [`${WASI}.path_filestat_set_times`]: as("set_times_at", (s) => [
    AT_CWD,
    FOLLOW,
    ...path(s, "/etc/passwd"),
    1n,
    1n,
    SetTime.ATIME,
  ]),
  [`${WASI}.path_link`]: as("link", (s) => [
    AT_CWD,
    0,
    ...path(s, "/open/a"),
    AT_CWD,
    ...path(s, "/open/linked", "second path"),
  ]),
  [`${WASI}.path_open`]: as("open", (s) => [
    AT_CWD,
    FOLLOW,
    ...path(s, "/etc/passwd"),
    0,
    BigInt(RIGHT_READ),
    0n,
    0,
    s.out(),
  ]),
  [`${WASI}.path_readlink`]: as("readlink", (s) => [
    AT_CWD,
    ...path(s, "/l1"),
    s.out("target", 100),
    100,
    s.out(),
  ]),
  [`${WASI}.path_remove_directory`]: as("remove", (s) => [AT_CWD, ...path(s, "/open/d")]),
  [`${WASI}.path_rename`]: as("rename", (s) => [
    AT_CWD,
    ...path(s, "/open/a"),
    AT_CWD,
    ...path(s, "/open/renamed", "second path"),
  ]),
  [`${WASI}.path_symlink`]: as("symlink", (s) => [
    ...path(s, "/etc/passwd"),
    AT_CWD,
    ...path(s, "/open/symlink", "second path"),
  ]),
  [`${WASI}.path_unlink_file`]: as("remove", (s) => [AT_CWD, ...path(s, "/open/b")]),
  [`${WASI}.poll_oneoff`]: as("poll", (s) => [s.ready(), s.out("events", 64), 2, s.out()]),
  [`${WASI}.clock_res_get`]: ofHost((s) => [Clock.MONOTONIC, s.out("result", 8)], {
    result: (told) => told.getBigUint64(0, true) === MILLISECOND_NS,
  }),
  [`${WASI}.clock_time_get`]: ofHost((s) => [Clock.MONOTONIC, 0n, s.out("result", 8)], {
    result: isNow,
  }),
  [`${WASI}.random_get`]: ofHost((s) => [s.out("bytes", 100), 100], { bytes: isRandom }),
  [`${WASI}.args_sizes_get`]: ofHost((s) => [s.out("count"), s.out("size")], {
    count: isWord(({ task }) => task.argv.count),
    size: isWord(({ task }) => task.argv.bytes.length),
  }),
  [`${WASI}.environ_sizes_get`]: ofHost((s) => [s.out("count"), s.out("size")], {
    count: isWord(({ task }) => task.environ.count),
    size: isWord(({ task }) => task.environ.bytes.length),
  }),

  [`${WASI}.fd_prestat_get`]: as("is_of_host", (s) => [s.preopened(), s.out("result", 8)]),
  [`${WASI}.fd_prestat_dir_name`]: as("is_of_host", (s) => [s.preopened(), s.out("name", 1), 1]),

  [`${FS}.chdir`]: as("chdir", (s) => path(s, "/home")),
  [`${FS}.fd_filestat_ext`]: as("fstat", (s) => [
    s.file(),
    s.out("result", STAT_BYTES),
    STAT_BYTES,
  ]),
  [`${FS}.fd_statfs`]: as("fstatfs", (s) => [
    s.file(),
    s.out("result", STATFS_BYTES),
    STATFS_BYTES,
  ]),
  [`${FS}.fd_lock`]: as("lock", (s) => [
    s.file(),
    Command.GET,
    LockMode.WRITE,
    Whence.SET,
    0n,
    0n,
    s.out("lock", LOCK_BYTES),
  ]),
  [`${FS}.memfd_create`]: as("memfd_create", (s) => [...path(s, "shared"), 0, s.out()]),
  // Only a file in memory has seals.
  [`${FS}.fd_get_seals`]: as("get_seals", (s) => [s.file(), s.out()], EINVAL),
  [`${FS}.getcwd`]: as("getcwd", (s) => [s.out("path", 100), 100, s.out()]),
  [`${FS}.nprocessors`]: ofHost((s) => [s.out()], { result: isWord(processors) }),
  [`${FS}.uname_release`]: ofHost((s) => [s.out("text", 100), 100], { text: isRelease }),
  [`${FS}.path_access`]: as("access", (s) => [AT_CWD, ...path(s, "/etc/passwd"), 4, FOLLOW]),
  [`${FS}.path_create_directory_mode`]: as("mknod", (s) => [
    AT_CWD,
    ...path(s, "/open/made"),
    DIRECTORY_MODE,
  ]),
  [`${FS}.path_filestat_ext`]: as("stat", (s) => [
    AT_CWD,
    FOLLOW,
    ...path(s, "/etc/passwd"),
    s.out("result", STAT_BYTES),
    STAT_BYTES,
  ]),
  [`${FS}.path_filestat_set_mode`]: as("chmod", (s) => [
    AT_CWD,
    ...path(s, "/etc/passwd"),
    FOLLOW,
    FILE_MODE,
  ]),
  [`${FS}.path_open_mode`]: as("open", (s) => [
    AT_CWD,
    FOLLOW,
    ...path(s, "/etc/passwd"),
    0,
    BigInt(RIGHT_READ),
    0n,
    0,
    FILE_MODE,
    s.out(),
  ]),
  [`${FS}.path_statfs`]: as("statfs", (s) => [
    AT_CWD,
    FOLLOW,
    ...path(s, "/etc/passwd"),
    s.out("result", STATFS_BYTES),
    STATFS_BYTES,
  ]),
  [`${FS}.path_truncate`]: as("truncate_at", (s) => [AT_CWD, ...path(s, "/etc/passwd"), 5n]),
  [`${FS}.path_mkfifo`]: as("mknod", (s) => [AT_CWD, ...path(s, "/open/fifo"), FILE_MODE]),
  [`${FS}.inotify_add_watch`]: as(
    "watch_file",
    (s) => [s.must(`${FS}.inotify_init1`, 0), ...path(s, "/open"), 0xfff],
    1,
  ),
  [`${FS}.sysinfo`]: as("sysinfo", (s) => [s.out("result", SYSINFO_BYTES), SYSINFO_BYTES]),
  [`${FS}.umask`]: as("umask", (s) => [0o22, s.out()]),

  [`${NET}.accept4`]: as("accept", (s) => [s.listener(), ...s.room(), 0, s.out()], BLOCK),
  [`${NET}.bind`]: as("bind", (s) => [s.socket(SocketType.STREAM), ...s.address(PORT)]),
  [`${NET}.connect`]: as("connect", (s) => [s.socket(SocketType.DGRAM), ...s.address(PORT)]),
  [`${NET}.getpeername`]: as("name_of", (s) => [s.connection()[0], ...s.room()]),
  [`${NET}.getsockname`]: as("name_of", (s) => [s.listener(), ...s.room()]),
  [`${NET}.getsockopt`]: as("option", (s) => [
    s.listener(),
    OptionLevel.SOCKET,
    SocketOption.TYPE,
    ...s.room("value", 4),
  ]),
  [`${NET}.recv`]: as("peek", (s) => [s.connection()[0], s.out("bytes", 5), 5, 0, s.out()], BLOCK),
  [`${NET}.recvfrom`]: as(
    "peek",
    (s) => [s.connection()[0], s.out("bytes", 5), 5, 0, ...s.room(), s.out(), s.out("flags")],
    BLOCK,
  ),
  [`${NET}.recvmsg`]: as(
    "peek",
    (s) => [
      s.connection()[0],
      s.out("bytes", 5),
      5,
      0,
      ...s.room(),
      0,
      0,
      s.out(),
      s.out("flags"),
      s.out("files"),
    ],
    BLOCK,
  ),
  [`${NET}.send`]: [
    as("push", (s) => [s.connection()[0], ...s.bytes(5), 0, s.out()]),
    as("push", (s) => [s.connection()[0], ...s.bytes(LONG), 0, s.out()]),
  ],
  [`${NET}.sendmsg`]: as("send", (s) => {
    s.socket(SocketType.DGRAM, PORT)
    return [s.socket(SocketType.DGRAM), ...s.bytes(5), 0, ...s.address(PORT), 0, 0, s.out()]
  }),
  [`${NET}.sendto`]: as("send", (s) => {
    s.socket(SocketType.DGRAM, PORT)
    return [s.socket(SocketType.DGRAM), ...s.bytes(5), 0, ...s.address(PORT), s.out()]
  }),
  [`${NET}.setsockopt`]: as("set_option", (s) => [
    s.listener(),
    OptionLevel.SOCKET,
    SocketOption.KEEPALIVE,
    s.args.words("value", 1),
    4,
  ]),
  [`${NET}.socket`]: as("socket", (s) => [Domain.INET4, SocketType.STREAM, 0, s.out()]),
  [`${NET}.socketpair`]: as("socket_pair", (s) => [
    Domain.UNIX,
    SocketType.STREAM,
    0,
    s.out("ends", 8),
  ]),

  [`${PROC}.children_cpu_time`]: as("children_time", (s) => [s.out("result", 8)]),
  [`${PROC}.claim_signal`]: as("take_signal", (s) => [s.out("info", INFO_BYTES)]),
  [`${PROC}.clock_nanosleep`]: as(
    "pause",
    (s) => [Clock.MONOTONIC, 0, s.times("time", 1n, 0n), s.out("rest", 16)],
    BLOCK,
  ),
  [`${PROC}.epoll_ctl`]: as("epoll_control", (s) => [
    s.epoll(),
    Ctl.ADD,
    s.pipe()[0],
    s.args.record(
      "event",
      new Uint8Array(BigInt64Array.of(BigInt(Ready.In), 7n).buffer),
      [0, 4],
      [8, 8],
    ),
  ]),
  [`${PROC}.epoll_pwait`]: as(
    "epoll_wait",
    (s) => [s.epoll(), s.out("events", 64), 4, -1n, s.args.longs("mask", 0n), s.out()],
    BLOCK,
  ),
  /** A record with the addresses of a path and of two lists. The Worker finds the file later. */
  [`${PROC}.exec`]: {
    by: By.HOST,
    given({ args }) {
      const [file] = args.text("file", "/none\0")
      const [word] = args.text("word", "word\0")
      const [setting] = args.text("setting", "A=b\0")
      const [words, settings] = [args.words("words", word, 0), args.words("settings", setting, 0)]
      const record = args.words("record", file, words, settings)
      return { args: [record, 12], through: [file, word, setting, words, settings] }
    },
  },
  [`${PROC}.exec_access`]: ofHost((s) => [...path(s, "tool"), ...path(s, "/bin", "second path")]),
  [`${PROC}.itimer_get`]: as("exchange_alarm", (s) => [REAL_TIMER, s.out("result", 32)]),
  [`${PROC}.itimer_set`]: as("exchange_alarm", (s) => [
    REAL_TIMER,
    s.args.longs("times", 0n, 0n, 5n, 0n),
    s.out("old", 32),
  ]),
  [`${PROC}.pipe`]: as("pipe", (s) => [s.out("ends", 8)]),
  [`${PROC}.pipe2`]: as("pipe", (s) => [s.out("ends", 8), 0]),
  [`${PROC}.poll`]: ofHost(
    (s) => [s.args.words("question", STARTED, ANY_CHILD, 0, 0), 1, 0, s.out("result", 16)],
    {
      result: ({ buffer }) =>
        Bun.deepEquals(Array.from(new Uint32Array(buffer)), [STARTED, ANY_CHILD, 1, 0]),
    },
    1,
  ),
  [`${PROC}.ppoll`]: as("poll", (s) => [
    s.ready(),
    s.out("events", 64),
    2,
    s.out(),
    s.args.longs("mask", 0n),
  ]),
  [`${PROC}.prlimit`]: as("prlimit", (s) => [
    ITSELF,
    Resource.DESCRIPTORS,
    s.args.longs("limits", 20n, 64n),
    s.out("old", 16),
  ]),
  [`${PROC}.signal_mask`]: as("mask", (s) => [
    MaskChange.Block,
    s.args.longs("mask", 1n << 14n),
    s.out("old", 8),
  ]),
  [`${PROC}.signal_pending`]: as("held_signals", (s) => [s.out("result", 8)]),
  [`${PROC}.signalfd`]: as("make", (s) => [-1, s.args.longs("mask", 1n), 0]),
  [`${PROC}.sigsuspend`]: as("suspend", (s) => [s.args.longs("mask", 0n), 8], BLOCK),
  [`${PROC}.sigtimedwait`]: as(
    "take_signal",
    (s) => [
      s.args.longs("mask", 1n),
      s.out("signal"),
      s.out("info", INFO_BYTES),
      s.times("time", 5n, 5n),
    ],
    BLOCK,
  ),
  [`${PROC}.timerfd_gettime`]: as("look_at_timer", (s) => [s.timer(), s.out("result", 32)]),
  [`${PROC}.timerfd_settime`]: as("set_timer", (s) => [
    s.timer(),
    0,
    s.times("times", 1n, 1n, 2n, 2n),
    s.out("old", 32),
  ]),
  [`${PROC}.tty_ioctl`]: [
    as("set_terminal", (s) => [s.terminal(), Ioctl.TCGETS, s.out("settings", TERMIOS_BYTES)]),
    as("set_terminal", (s) => {
      const master = s.terminal()
      return [master, Ioctl.TCSETS, s.args.input("settings", s.settings(master))]
    }),
    as("set_terminal", (s) => [
      s.terminal(),
      Ioctl.TIOCSWINSZ,
      s.args.words("size", 0x0050_0019, 0),
    ]),
    as("set_terminal", (s) => [s.terminal(), Ioctl.TIOCSPTLCK, s.args.words("lock", 0)]),
  ],
  [`${PROC}.tty_open_peer`]: as("open_peer", (s) => [s.unlocked(), PtyFlag.NOCTTY, s.out()]),
  [`${PROC}.tty_openpt`]: as("open_master", (s) => [PtyFlag.NOCTTY, s.out()]),
  [`${PROC}.wait_job`]: ofHost(
    (s) => [1, 1, s.out("result", 8)],
    { result: nothing },
    -Errno.CHILD,
  ),
  [`${PROC}.waitid`]: as(
    "wait",
    (s) => [WaitId.ALL, 0, WaitOption.EXITED | WaitOption.NOHANG, s.out("child", 32)],
    -Errno.CHILD,
  ),
}
/** Calls that lanes have no shape for. */
const WITHOUT_SHAPE = ["random_get", "args_sizes_get", "environ_sizes_get", "clock_time_get"].map(
  (name) => `${WASI}.${name}`,
)
/** Only programs with threads have these, and none of them is behind a lane. */
const FOR_WAITS = [`${PROC}.__waffle_wait32`, `${PROC}.__waffle_wait64`]
const FOR_THREADS = [`${PROC}.thread_exit`, "wasi.thread-spawn"]
/** Only programs with shared memory have this. `shared-memory/entry/crossings.test.ts` knows what it writes. */
const FOR_MAPPINGS = [`${FS}.mmap_shared`]
const NAMES = Array.from(
  new Set(Array.from(SHAPES.keys()).concat(Array.from(MORE), WITHOUT_SHAPE, FOR_WAITS)),
)

interface Row {
  readonly name: string
  readonly right: Right
}
const ROWS: readonly Row[] = Object.entries(RIGHT).flatMap(([name, rights]) =>
  [rights].flat().map((right) => ({ name, right })),
)
const isList = (name: string): boolean => /\.fd_p?(read|write)$/.test(name)

// Programs beside the core

/** Who has done the work, as `Right.by` has it. */
function doneBy({ reads }: Scene, { by }: Right, { name, reached }: Outcome): string {
  if (reached.some((call) => call.startsWith("slow."))) return "the import that was there before"
  if (!reads.isInModule(name)) return By.HOST
  return reached.includes(by) ? by : reached.join(" ")
}
/** The places where the host has left something else than its answer. One that no row says anything about counts as well. */
function wrongPlaces(scene: Scene, { by, told = {} }: Right, places: readonly Part[]): string[] {
  if (by !== By.HOST) return []
  const answers = places.filter(({ role }) => role === Role.OUTPUT)
  const isRight = (part: Part): boolean =>
    told[part.name]?.(new DataView(scene.args.told(part).buffer), scene) ?? false
  return answers.filter((part) => !isRight(part)).map(({ name }) => name)
}
/** Makes a call as it is right, and says what is wrong with it. */
function wrongWith({ name, right }: Row, changes: boolean): object | undefined {
  const scene = new Scene({ changes })
  const { args, through = [] } = right.given(scene)
  const places = scene.args.leadTo(args, through)
  scene.args.mark(places)
  const outcome = scene.reads.look(name, args, { through })
  const { answer, unread, repeated, readOutputs } = outcome
  const found = {
    answer,
    by: doneBy(scene, right, outcome),
    unread,
    repeated,
    readOutputs,
    wrongPlaces: wrongPlaces(scene, right, places),
    faults: broken(scene.world),
  }
  const [none, { by, answer: wanted = 0 }] = [[], right]
  const isRight = Bun.deepEquals(found, {
    answer: wanted,
    by,
    unread: none,
    repeated: none,
    readOutputs: none,
    wrongPlaces: none,
    faults: none,
  })
  return isRight ? undefined : { name, ...found }
}
inRust("a call reads all that it is given, once, and nothing where its answer goes", () => {
  expect(ROWS.flatMap((row) => wrongWith(row, false) ?? [])).toEqual([])
})
inRust("a call answers the same when all that it has read changes at once", () => {
  const rows = ROWS.filter(({ name }) => !isList(name))
  expect(rows.flatMap((row) => wrongWith(row, true) ?? [])).toEqual([])
})
/** Where the open file is before the call. */
const OFFSET = 5
/**
 * How far a refused call moves the open file all the same. A short read has already brought its bytes when it finds no place for them, and
 * they are lost. A long one puts the open file back.
 */
function lostBy(name: string, places: readonly Part[]): number {
  if (name !== `${WASI}.fd_read`) return 0
  const pieces = places.filter((part) => part.name === "one" || part.name === "two")
  const bytes = pieces.reduce((sum, part) => sum + part.bytes, 0)
  return bytes > LONG ? 0 : bytes
}
inRust("a list that changes after the first look is refused, and no byte finds a place", () => {
  for (const { name, right } of ROWS.filter((row) => isList(row.name))) {
    const scene = new Scene({ changes: true })
    const { args: own, reads, task, world } = scene
    world.root.put("/open/a", BEFORE)
    const { args, through = [] } = right.given(scene)
    const fd = Number(args[0])
    expect(world.by.seek(task, fd, OFFSET, Whence.SET)).toBe(OFFSET)
    const places = own.leadTo(args, through)
    own.mark(places)
    const { answer, repeated, unread, readOutputs } = reads.look(name, args, { through })
    const answers = places.filter(({ role }) => role === Role.OUTPUT)
    const touched = answers.filter((part) => !isUntouched(own.told(part)))
    // All of the list was read, or it would be among what was not.
    expect({ name, answer, repeated, unread, readOutputs, touched }).toEqual({
      name,
      answer: EFAULT,
      repeated: [],
      unread: name.endsWith("write") ? ["one", "two"] : [],
      readOutputs: [],
      touched: [],
    })
    expect([name, world.by.seek(task, fd, 0, Whence.CUR)]).toEqual([
      name,
      OFFSET + lostBy(name, places),
    ])
    expect(world.root.read("/open/a")).toEqual(BEFORE)
  }
})

/** The place in the module that reads this argument first. Nobody can plant anything where the host or a copy reads. */
function siteOf({ reads }: Outcome, { at, fields }: Part): number | undefined {
  const [from, length] = fields.at(-1)!
  const last = at + from + length - 1
  const read = reads.find((one) => one.at <= last && one.at + one.bytes > last)
  return read?.by === By.MODULE ? read.site : undefined
}
inRust("a second read of any argument is noticed", () => {
  const missed: string[] = []
  let planted = 0
  for (const { name, right } of ROWS) {
    const quiet = new Scene({ changes: false })
    const { args, through = [] } = right.given(quiet)
    const seen = quiet.reads.look(name, args, { through })
    const given = quiet.args.leadTo(args, through).filter(({ role }) => role !== Role.OUTPUT)
    for (const part of given) {
      const site = siteOf(seen, part)
      if (site === undefined) continue
      const scene = new Scene({ changes: false, isTwice: (one) => one === site })
      const again = right.given(scene)
      planted++
      const { answer, repeated } = scene.reads.look(name, again.args, again)
      const isNoticed = repeated.some((one) => one.part.split(" and ").includes(part.name))
      if (!isNoticed || answer !== seen.answer) missed.push(`${name} ${part.name}`)
    }
  }
  expect(missed).toEqual([])
  expect(planted).toBeGreaterThan(60)
})

inRust("one read passes, and a second one or none does not", () => {
  const name = `${PROC}.signal_mask`
  const ask = ({ args }: Scene): Args => [MaskChange.Block, args.longs("mask", 1n), 0]
  const scene = new Scene()
  const outcome = scene.reads.call(name, ask(scene))
  expect(outcome.readersOf("mask")).toEqual([By.MODULE])
  const { site } = outcome.reads[0]!
  const twice = new Scene({ isTwice: (one) => one === site })
  expect(() => twice.reads.call(name, ask(twice))).toThrow(`${name} reads twice`)
  const { reads, args } = new Scene()
  const spare = args.longs("spare", 1n)
  expect(() => reads.call(name, [MaskChange.Block, 0, 0], { through: [spare] })).toThrow(
    `${name} was not seen to read spare`,
  )
})
inRust("the module reads little by itself, and has much copied", () => {
  const readers = (bytes: number): readonly By[] => {
    const scene = new Scene({ changes: false })
    const [end] = scene.connection()
    const args = [end, ...scene.bytes(bytes), 0, scene.out()]
    return scene.reads.call(`${NET}.send`, args).readersOf("bytes")
  }
  expect(readers(5)).toEqual([By.MODULE])
  expect(readers(LONG)).toEqual([By.COPY])
})
inRust("two arguments at one place are read once for each", () => {
  const name = `${WASI}.path_rename`
  const { reads, args } = new Scene({ changes: false })
  const [at, bytes] = args.text("from", "/open/a")
  expect(() => reads.call(name, [AT_CWD, at, bytes, AT_CWD, at, bytes])).toThrow("reads twice")
  args.again("to", "from")
  const { answer, reached } = reads.call(name, [AT_CWD, at, bytes, AT_CWD, at, bytes])
  expect(answer).toBe(0)
  expect(reached).toContain("kernel.rename")
})
/** Its first byte is a slash after the first look, or is none any more. */
const TURNED = String.fromCharCode("/".charCodeAt(0) ^ 0xff)
inRust("a path over 64 bytes starts where its only look says", () => {
  for (const [first, back] of [
    [`/open/${TURNED}`, "../../open"],
    [TURNED, ".."],
  ] as const) {
    const scene = new Scene({ changes: true })
    const made = scene.reads.look(`${WASI}.path_create_directory`, [
      AT_CWD,
      ...path(scene, `/open/${TURNED}`),
    ])
    const moved = scene.reads.look(`${FS}.chdir`, scene.args.text("folder", "/open"))
    expect([made.answer, moved.answer]).toEqual([0, 0])
    const long = `${first}/${`${back}/${TURNED}/`.repeat(20)}../a`
    const asked = [
      AT_CWD,
      FOLLOW,
      ...path(scene, long),
      scene.out("result", STAT_BYTES),
      STAT_BYTES,
    ]
    const { answer, repeated, unread } = scene.reads.look(`${FS}.path_filestat_ext`, asked)
    expect([long.slice(0, 7), answer, repeated, unread]).toEqual([long.slice(0, 7), 0, [], []])
  }
})
inRust("after a wait a call reads the rest of its list, and all of its questions again", () => {
  const scene = new Scene({ changes: false })
  const { args, reads, task, world } = scene
  const [end, other] = scene.pipe()
  reads.onWait = () => void world.by.write(task, other, new Uint8Array(1))
  const count = scene.out("count")
  const asked = scene.asked(toRead(end))
  const poll = reads.look(`${WASI}.poll_oneoff`, [asked, scene.out("events", 32), 1, count])
  expect([poll.answer, args.word(count), poll.readAgain]).toEqual([0, 1, ["questions"]])
  // The first look of a poll is one that never waits. For the next one all questions go to the kernel again.
  const looks = poll.repeated.map(({ part, times }) => `${part} ${times}`)
  expect(Array.from(new Set(looks))).toEqual(["questions 2"])
  world.by.read(task, end, new Uint8Array(1))
  const list = args.list("list", [args.output("one", 5), 5])
  const read = reads.call(`${WASI}.fd_read`, [end, list, 1, count])
  expect([read.answer, args.word(count), read.readAgain]).toEqual([0, 1, ["list"]])
})
inRust("a wait for a word looks at it before it is in the queue and behind that", () => {
  const WORD = 4
  const [CHANGED, NO_END] = [1, -1n]
  const look = (changes: boolean): Outcome => {
    const { reads, args } = new Scene({ changes })
    const at = args.room("word", WORD, Role.INPUT, 2)
    return reads.call(`${PROC}.__waffle_wait32`, [at, 0, NO_END, 0])
  }
  const [quiet, changed] = [look(false), look(true)]
  expect([quiet.answer, changed.answer]).toEqual([BLOCK, CHANGED])
  expect(changed.reached).toContain("kernel.leave_wait")
})

// All calls that there are

const pointers = (name: string): number =>
  SHAPES.get(name)?.parts.filter(({ kind }) => kind !== Kind.I32 && kind !== Kind.I64).length ?? 0
inRust("the core has no call that this file does not know", () => {
  const { reads } = new Scene()
  const { module } = reads.watched
  const offered = WebAssembly.Module.exports(module).filter(({ name }) => name.includes("."))
  expect(offered.length).toBeGreaterThan(100)
  const others = offered.map(({ name }) => name).filter((name) => !NAMES.includes(name))
  expect(others.toSorted()).toEqual(FOR_MAPPINGS.concat(FOR_THREADS))
  expect(NAMES.filter((name) => pointers(name) > 0 && !RIGHT[name])).toEqual([])
})
/** Something for each argument, whatever the call makes of it. `kind` says which of them lead to memory, and where a length goes. */
function anyArguments(name: string, { bytes }: Arguments): Args {
  const { parts = [], wide = [] } = SHAPES.get(name) ?? {}
  const args: (number | bigint)[] = wide.map((isWide) => (isWide ? 1n : 1))
  for (const { kind, at } of parts) {
    const [from, to] = [64 + at * 64, 4096 + at * 128]
    bytes.fill(0x61, from, from + 16)
    const given = [[], [], [from], [from, 16], [to, 100], [to, 100], [to, from]][kind]!
    for (const [i, value] of given.entries()) args[at + i] = value
  }
  return args
}
/** They end the program. */
const ENDS: ReadonlySet<string> = new Set([`${WASI}.proc_exit`, `${PROC}.__waffle_fatal`])
const THREAD_KILL = `${PROC}.thread_kill`
/** Signal 0 only asks whether the first thread is there. Any other one would end the program. */
const PROBE: Args = [1, 0]
inRust("no call reads its memory twice, whatever is in it", () => {
  const wrong: object[] = []
  for (const name of SHAPES.keys()) {
    if (ENDS.has(name)) continue
    const { reads, args, world } = new Scene()
    const given = name === THREAD_KILL ? PROBE : anyArguments(name, args)
    const outcome = reads.look(name, given)
    const [repeated, faults] = [outcome.repeated, broken(world)]
    const hasRead = pointers(name) === 0 && outcome.reads.length > 0
    if (repeated.length + faults.length > 0 || hasRead)
      wrong.push({ name, answer: outcome.answer, repeated: repeated.slice(0, 2), faults, hasRead })
  }
  expect(wrong).toEqual([])
})

inRust("a signal for a thread reads nothing, and tells whether the thread is there", () => {
  const { reads } = new Scene()
  const [there, missing] = [1, 2].map((thread) => reads.look(THREAD_KILL, [thread, 0]))
  expect([there!.answer, missing!.answer]).toEqual([0, -Errno.SRCH])
  expect([there!.reads, missing!.reads]).toEqual([[], []])
})

// Programs behind lanes

const forLanes =
  core === Core.TYPESCRIPT
    ? new Uint8Array(0)
    : ((await buildOf(core, coreFile)(LANES_FILE)) as Uint8Array)
inRust(
  "behind a lane, a call reads each argument once in the window or once in the room",
  async () => {
    const wrong: object[] = []
    let made = 0
    for (const { name, right } of ROWS) {
      const scene = new Scene({ changes: false }, (world) => new LaneReads(world, forLanes))
      const lane = scene.lane!
      if (!lane.isInModule(name)) continue
      made++
      const { args, through = [] } = right.given(scene)
      const { window, room } = await lane.look(name, args, { through })
      const unread = window.unread.filter((part) => room.unread.includes(part))
      const both = lane.args
        .leadTo(args, through)
        .map((part) => part.name)
        .filter((part) => window.readersOf(part).length > 0 && room.readersOf(part).length > 0)
      const found = {
        answer: window.answer,
        isBy: room.reached.includes(right.by),
        unread,
        both,
        window: window.repeated,
        room: room.repeated.slice(0, 2),
        readOutputs: window.readOutputs.concat(room.readOutputs),
        faults: broken(scene.world),
      }
      const none: never[] = []
      const isRight = Bun.deepEquals(found, {
        answer: right.answer ?? 0,
        isBy: true,
        unread: none,
        both: none,
        window: none,
        room: none,
        readOutputs: none,
        faults: none,
      })
      if (!isRight) wrong.push({ name, ...found, reached: room.reached.join(" ") })
    }
    expect(wrong).toEqual([])
    expect(made).toBeGreaterThan(70)
  },
)
inRust("what a lane copies into the room is not seen in the window", async () => {
  const scene = new Scene({ changes: false }, (world) => new LaneReads(world, forLanes))
  const { window, room } = await scene.lane!.look(`${FS}.chdir`, path(scene, "/home"))
  expect(window.unread).toEqual(["path"])
  expect(room.readersOf("path")).toEqual([By.MODULE])
})
inRust("a second read in the room of the lanes is noticed", async () => {
  const look = async (isTwice?: Options["isTwice"]): Promise<Outcome> => {
    const scene = new Scene({ changes: false }, (world) => new LaneReads(world, forLanes, isTwice))
    return (await scene.lane!.look(`${FS}.chdir`, path(scene, "/home"))).room
  }
  const { reads } = await look()
  const twice = await look((site) => site === reads[0]!.site)
  expect(twice.repeated.map(({ part }) => part)).toContain("path")
})
