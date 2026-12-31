/**
 * A program that makes one call while a second thread changes whatever the call has read, and what the call leaves behind: the bytes
 * at its places for answers, and what another program finds in the same system afterwards. That one's memory stays as it is.
 */
import { BLOCK } from "../../../kernel/abi/calls.ts"
import { Access, P, Errno } from "../../../kernel/tables/layout.ts"
import { Domain, SocketType } from "../../../kernel/tables/sockets.ts"
import type { Task } from "../../../kernel/worker/task/task.ts"
import { copyOf, differences, tablesOf } from "../compared-tables.ts"
import { AT_CWD, broken, makeWorld, type World } from "../world.ts"
import { type Args, type Arguments, GuestReads, Role } from "./guest-reads.ts"
import { FOLLOW, STAT_BYTES } from "../../../kernel/abi/file-calls.ts"
import { Sub } from "../../../kernel/abi/poll-wire.ts"
import { OptionLevel, SocketOption } from "../../../kernel/abi/socket-wire.ts"
import {
  Clock,
  FdFlag,
  FT_DIR,
  FT_FILE,
  FT_SOCKET,
  FT_SYMLINK,
  FT_UNKNOWN,
  Open,
  Resource,
  RIGHT_READ,
  RIGHT_WRITE,
  SetTime,
  Signal,
  Whence,
} from "../../../kernel/abi/wire.ts"
import { Ctl, Flag } from "../../../kernel/tables/events.ts"
import { Errno as FileErrno } from "../../../kernel/tables/files.ts"
import { LockMode } from "../../../kernel/tables/file-locks.ts"
import { MaskChange, Ready } from "../../../kernel/tables/process.ts"
import { Ioctl, PtyFlag } from "../../../kernel/tables/termios.ts"
import { Command } from "../core/added.ts"
import { putQuestions, toRead, toWrite } from "../core/polling.ts"
import { inet, unix } from "../core/socket-steps.ts"

export const WASI = "wasi_snapshot_preview1"
export const [FS, PROC, NET] = ["runtime_fs", "runtime_proc", "runtime_net"]
/** Two pages, as `GuestReads` has them. */
const MEMORY_BYTES = 0x20000
/** Addresses of which at least a part of any four bytes is outside the memory. */
export const OUTSIDE = [MEMORY_BYTES - 1, MEMORY_BYTES, 0x7fffffff, -4, -1] as const
/** What a place for an answer has until somebody writes there. No descriptor has this number four times. */
const UNTOUCHED = 0x7e
export const OWN_MEMORY = "the memory of the program"
/** Below this no argument lies, so that a number among the arguments is never taken for an address. */
const NO_ADDRESS = 1024

interface Call {
  readonly args: Args
  /** Where the pieces of a record lead. */
  readonly through?: readonly number[]
  readonly answer?: number
  /** What there is to see of the call. Before it, this has to be something else than `leaves`. */
  readonly tells: () => unknown
  readonly leaves: unknown
}
interface Facts {
  readonly type: number
  readonly mode: number
  readonly size: number
  readonly links: number
}

export class Records {
  readonly task: Task
  readonly reads: GuestReads
  /** Where the arguments of the call go. */
  readonly args: Arguments
  /** Where each path among them is. */
  readonly paths = new Map<number, number>()
  /** The same process, whose memory nobody changes. */
  private readonly quiet: GuestReads
  private readonly began: ReadonlySet<string>
  constructor(
    names: readonly string[],
    changes = true,
    readonly world: World = makeWorld(),
  ) {
    this.task = world.seat.proc
    this.reads = new GuestReads(world, names, { changes })
    this.quiet = new GuestReads(world, names, { changes: false })
    this.args = this.reads.args
    this.args.room("no argument", NO_ADDRESS, Role.OUTPUT)
    this.began = new Set(this.names())
  }

  // Arguments

  path(text: string, name = "path"): [at: number, bytes: number] {
    const [at, bytes] = this.args.text(name, text)
    this.paths.set(at, bytes)
    return [at, bytes]
  }
  room(name: string, bytes = 4): number {
    const at = this.args.output(name, bytes)
    this.args.bytes.fill(UNTOUCHED, at, at + bytes)
    return at
  }
  /** Seconds in 64 bits and nanoseconds in 32, as `struct timespec` has them. */
  times(name: string, ...values: readonly bigint[]): number {
    const bytes = new Uint8Array(BigInt64Array.from(values).buffer)
    const fields = values.map((_, i): [number, number] => [i * 8, i % 2 === 0 ? 8 : 4])
    return this.args.record(name, bytes, ...fields)
  }

  // Answers in the memory of the call

  view(at: number, bytes: number): DataView {
    return new DataView(this.args.bytes.slice(at, at + bytes).buffer)
  }
  word(at: number): number {
    return this.args.word(at)
  }
  long(at: number): bigint {
    return this.view(at, 8).getBigInt64(0, true)
  }
  longs(at: number, count: number): readonly bigint[] {
    return Array.from({ length: count }, (_, i) => this.long(at + i * 8))
  }
  text(at: number, bytes: number): string {
    return String.fromCharCode(...this.args.bytes.subarray(at, at + bytes))
  }

  // What another program says

  ask(name: string, ...args: Args): number {
    const { answer } = this.quiet.look(name, args)
    if (answer === BLOCK) throw new Error(`${name} waits`)
    return answer
  }
  /** An argument for `ask`. */
  given(bytes: Uint8Array): [at: number, bytes: number] {
    return [this.quiet.args.input("given", bytes), bytes.length]
  }
  /** What a call leaves in room for so many bytes, or its errno. */
  told(name: string, bytes: number, args: (out: number) => Args): DataView | number {
    const { args: own } = this.quiet
    const out = own.output("told", bytes)
    const answer = this.ask(name, ...args(out))
    return answer === 0 ? new DataView(own.bytes.slice(out, out + bytes).buffer) : answer
  }
  /** The same as numbers of 64 bits. */
  toldLongs(name: string, count: number, args: (out: number) => Args): readonly bigint[] | number {
    const view = this.told(name, count * 8, args)
    if (typeof view === "number") return view
    return Array.from({ length: count }, (_, i) => view.getBigInt64(i * 8, true))
  }
  /** What a call that has to go well says first. */
  toldWord(name: string, ...args: Args): number {
    const view = this.told(name, 4, (out) => args.concat(out))
    if (typeof view === "number") throw new Error(`${name}: ${view}`)
    return view.getInt32(0, true)
  }
  /** What a call says about a socket that has an address, or its errno. The room has the length behind it. */
  addressBy(name: string, fd: number): readonly number[] | number {
    const ROOM = 100
    const [length] = this.given(new Uint8Array(Uint32Array.of(ROOM).buffer))
    const view = this.told(name, ROOM, (out) => [fd, out, length])
    if (typeof view === "number") return view
    return Array.from(new Uint8Array(view.buffer, 0, this.quiet.args.word(length)))
  }

  // Files

  open(path: string, access: Access = Access.Read | Access.Write, by = this.task): number {
    const fd = this.world.by.open(by, AT_CWD, path, true, 0, access, 0, 0)
    if (fd < 0) throw new Error(`${path}: ${fd}`)
    return fd
  }
  facts(path: string): Facts | number {
    const seen = this.world.root.stat(path, false)
    if (typeof seen === "number") return seen
    return { type: seen.type, mode: seen.mode & 0o7777, size: seen.size, links: seen.nlink }
  }
  fileAt(path: string): number {
    return this.world.root.look(path, false).ino
  }
  /** Which file a descriptor stands for, or an errno. */
  fileOf(fd: number): number {
    const seen = this.world.by.fstat(this.task, fd)
    return typeof seen === "number" ? seen : seen.ino
  }
  private names(): readonly string[] {
    return this.world.root.names("/open").map(({ name }) => name)
  }
  /** What is in `/open` that wasn't, and what isn't any more. */
  changedNames(): readonly string[] {
    const now = new Set(this.names())
    const added = Array.from(now).filter((name) => !this.began.has(name))
    const gone = Array.from(this.began).filter((name) => !now.has(name))
    return added.map((name) => `+${name}`).concat(gone.map((name) => `-${name}`))
  }

  // Other things

  pipe(): readonly [reads: number, writes: number] {
    return this.world.by.pipe(this.task)
  }
  socket(domain: Domain, type: SocketType): number {
    return this.toldWord(`${NET}.socket`, domain, type, 0)
  }
  /** A socket that has this address. */
  bound(type: SocketType, address: Uint8Array): number {
    const fd = this.socket(Domain.INET4, type)
    this.well(`${NET}.bind`, fd, ...this.given(address))
    return fd
  }
  listener(address: Uint8Array): number {
    const fd = this.bound(SocketType.STREAM, address)
    this.well(`${NET}.listen`, fd, 5)
    return fd
  }
  connectedTo(address: Uint8Array): number {
    const fd = this.socket(Domain.INET4, SocketType.STREAM)
    this.well(`${NET}.connect`, fd, ...this.given(address))
    return fd
  }
  /** What prepares a call has to go well. */
  well(name: string, ...args: Args): number {
    const answer = this.ask(name, ...args)
    if (answer !== 0) throw new Error(`${name}: ${answer}`)
    return answer
  }
  /** A new descriptor. */
  made(name: string, ...args: Args): number {
    const fd = this.ask(name, ...args)
    if (fd < 0) throw new Error(`${name}: ${fd}`)
    return fd
  }
  processWord(field: P): number {
    return this.world.kernel.proc(this.task.slot, field)
  }
  faults(): readonly string[] {
    return broken(this.world)
  }
  /** What a call answers, or what it throws. */
  answerOf(name: string, args: Args): number | string {
    try {
      return this.reads.look(name, args).answer
    } catch (error) {
      return String(error)
    }
  }
  /** Makes a call that has to change nothing, neither in the system nor in the memory, and says what it answers and what is different. */
  refused(name: string, args: Args): { answer: number; changes: readonly string[] } {
    const { bytes } = this.args
    const [tables, before] = [copyOf(tablesOf(this.world)), bytes.slice()]
    const { answer } = this.reads.look(name, args)
    const changes = differences(tables, tablesOf(this.world), true)
    const isSame = Buffer.compare(before, bytes) === 0
    return { answer, changes: isSame ? changes : changes.concat(OWN_MEMORY) }
  }
}

/** Seconds and nanoseconds, or microseconds in a `struct timeval`, one behind the other. */
const secondsOf = (longs: readonly bigint[] | number, parts: bigint): unknown =>
  typeof longs === "number"
    ? longs
    : [0, 2].map((i) => Math.round(Number(longs[i]!) + Number(longs[i + 1]!) / Number(parts)))

// The calls

export const { FAULT, INVAL, NOENT, AGAIN, INTR } = Errno
export const { NAMETOOLONG, NOTEMPTY } = FileErrno
export const [PASSWD, PASSWD_BYTES] = ["/etc/passwd", 100]
const [OLD_STAT_BYTES, FDSTAT_BYTES, STATFS_BYTES, TERMIOS_BYTES] = [64, 24, 88, 60]
export const [LOCK_BYTES, INFO_BYTES, SIGNAL_BYTES, EPOLL_BYTES] = [24, 24, 128, 16]
export const [NS, US] = [1_000_000_000n, 1_000_000n]
/** `setitimer`'s clock of the wall, and the process of `prlimit` that calls. */
const [REAL_TIMER, ITSELF] = [0, 0]
export const [HUP, USR1] = [1n << 0n, 1n << 9n]
export const USR1_NUMBER = 10
const DONTWAIT = 0x40
const PORT = 8193
export const HERE = inet(PORT)
const NEW_MASK = 0o27
/** The mask that a program begins with. */
const OLD_MASK = 0o22

export interface Case {
  readonly name: string
  readonly what?: string
  /** What it says to an address outside the memory, when that isn't `EFAULT`. */
  readonly errno?: Errno
  readonly given: (s: Records) => Call
}
const of = (name: string, given: Case["given"], what?: string, errno?: Errno): Case => ({
  name,
  given,
  ...(what !== undefined && { what }),
  ...(errno !== undefined && { errno }),
})
/** What a socket gets, without waiting for it. */
function received(s: Records, fd: number, bytes: number): string | number {
  const [COUNT, FLAGS] = [bytes, bytes + 4]
  const view = s.told(`${NET}.recvfrom`, bytes + 8, (out) => [
    fd,
    out,
    bytes,
    DONTWAIT,
    0,
    0,
    out + COUNT,
    out + FLAGS,
  ])
  if (typeof view === "number") return view
  return String.fromCharCode(...new Uint8Array(view.buffer, 0, view.getUint32(COUNT, true)))
}
/** The first word of each record that waits in this descriptor. */
export function wordsIn(s: Records, fd: number, bytes: number): readonly number[] | number {
  const into = new Uint8Array(bytes)
  const words: number[] = []
  for (;;) {
    const count = s.world.by.read(s.task, fd, into)
    if (count <= 0) return words.length > 0 || count === -AGAIN ? words : count
    words.push(new DataView(into.buffer).getInt32(0, true))
  }
}
/** What an epoll tells now: how many, and of the first one its bits and its number. */
function toldBy(s: Records, epoll: number): unknown {
  const COUNT = EPOLL_BYTES * 4
  const view = s.told(`${PROC}.epoll_pwait`, COUNT + 4, (out) => [
    epoll,
    out,
    4,
    0n,
    0,
    out + COUNT,
  ])
  if (typeof view === "number") return view
  const count = view.getUint32(COUNT, true)
  return count === 0 ? [] : [count, view.getUint32(0, true), view.getBigUint64(8, true)]
}
export const epollEvent = (bits: number, about: bigint): Uint8Array =>
  new Uint8Array(BigInt64Array.of(BigInt(bits), about).buffer)
/** Has HUP held back, so that whoever wants it has to take it. */
export function holdsBack(s: Records, mask = HUP): void {
  const [at] = s.given(new Uint8Array(BigInt64Array.of(mask).buffer))
  s.well(`${PROC}.signal_mask`, MaskChange.Set, at, 0)
}
const maskOf = (s: Records): readonly bigint[] | number =>
  s.toldLongs(`${PROC}.signal_mask`, 1, (out) => [MaskChange.Block, 0, out])
const mode = (type: number, bits: number, size = 0, links = 1): unknown => ({
  type,
  mode: bits,
  size,
  links,
})

export const NAMES: readonly Case[] = [
  of(`${WASI}.path_create_directory`, (s) => ({
    args: [AT_CWD, ...s.path("/open/made")],
    tells: () => [s.facts("/open/made"), s.changedNames()],
    leaves: [mode(FT_DIR, 0o700, 0, 2), ["+made"]],
  })),
  of(`${FS}.path_create_directory_mode`, (s) => ({
    args: [AT_CWD, ...s.path("/open/made"), 0o710],
    tells: () => [s.facts("/open/made"), s.changedNames()],
    leaves: [mode(FT_DIR, 0o710, 0, 2), ["+made"]],
  })),
  of(`${FS}.path_mkfifo`, (s) => ({
    args: [AT_CWD, ...s.path("/open/fifo"), 0o640],
    tells: () => [s.facts("/open/fifo"), s.changedNames()],
    // Preview 1 has no type for one.
    leaves: [mode(FT_UNKNOWN, 0o640), ["+fifo"]],
  })),
  of(`${WASI}.path_remove_directory`, (s) => ({
    args: [AT_CWD, ...s.path("/open/d")],
    tells: () => [s.facts("/open/d"), s.changedNames()],
    leaves: [-NOENT, ["-d"]],
  })),
  of(`${WASI}.path_unlink_file`, (s) => ({
    args: [AT_CWD, ...s.path("/open/b")],
    tells: () => [s.facts("/open/b"), s.changedNames()],
    leaves: [-NOENT, ["-b"]],
  })),
  of(`${WASI}.path_link`, (s) => ({
    args: [AT_CWD, 0, ...s.path("/open/a"), AT_CWD, ...s.path("/open/linked", "second path")],
    tells: () => [s.facts("/open/linked"), s.facts("/open/a"), s.changedNames()],
    leaves: [mode(FT_FILE, 0o666, 4096, 2), mode(FT_FILE, 0o666, 4096, 2), ["+linked"]],
  })),
  of(`${WASI}.path_rename`, (s) => {
    const file = s.fileAt("/open/a")
    return {
      args: [AT_CWD, ...s.path("/open/a"), AT_CWD, ...s.path("/open/renamed", "second path")],
      tells: () => [
        s.changedNames(),
        s.world.root.isThere("/open/renamed") && s.fileAt("/open/renamed"),
      ],
      leaves: [["+renamed", "-a"], file],
    }
  }),
  of(`${WASI}.path_symlink`, (s) => ({
    args: [...s.path(PASSWD), AT_CWD, ...s.path("/open/symlink", "second path")],
    tells: () => [s.world.root.readlink("/open/symlink"), s.changedNames()],
    leaves: [PASSWD, ["+symlink"]],
  })),
  of(`${WASI}.path_readlink`, (s) => {
    const [text, count] = [s.room("text", 40), s.room("count")]
    return {
      args: [AT_CWD, ...s.path("/l1"), text, 40, count],
      tells: () => [s.word(count), s.text(text, PASSWD.length), s.args.bytes[text + PASSWD.length]],
      leaves: [PASSWD.length, PASSWD, UNTOUCHED],
    }
  }),
  of(
    `${WASI}.path_readlink`,
    (s) => {
      const [text, count] = [s.room("text", 8), s.room("count")]
      return {
        args: [AT_CWD, ...s.path("/l1"), text, 4, count],
        tells: () => [s.word(count), s.text(text, 5)],
        leaves: [4, "/etc~"],
      }
    },
    "into less room than the text needs",
  ),
  of(`${WASI}.path_open`, (s) => {
    const [out, file] = [s.room("descriptor"), s.fileAt(PASSWD)]
    return {
      args: [AT_CWD, FOLLOW, ...s.path(PASSWD), 0, BigInt(RIGHT_READ), 0n, 0, out],
      tells: () => [
        s.fileOf(s.word(out)),
        s.world.by.write(s.task, s.word(out), new Uint8Array(1)),
      ],
      leaves: [file, -Errno.BADF],
    }
  }),
  of(`${FS}.path_open_mode`, (s) => {
    const out = s.room("descriptor")
    const rights = BigInt(RIGHT_READ | RIGHT_WRITE)
    return {
      args: [AT_CWD, FOLLOW, ...s.path("/open/file"), Open.CREAT, rights, 0n, 0, 0o640, out],
      tells: () => {
        const facts = s.facts("/open/file")
        return [
          facts,
          s.changedNames(),
          typeof facts !== "number" && s.fileOf(s.word(out)) === s.fileAt("/open/file"),
        ]
      },
      leaves: [mode(FT_FILE, 0o640), ["+file"], true],
    }
  }),
  of(`${WASI}.path_filestat_get`, (s) => {
    const out = s.room("facts", OLD_STAT_BYTES)
    return {
      args: [AT_CWD, FOLLOW, ...s.path(PASSWD), out],
      tells: () => [s.long(out + 8), s.long(out + 24), s.long(out + 32)],
      leaves: [BigInt(s.fileAt(PASSWD)), 1n, BigInt(PASSWD_BYTES)],
    }
  }),
  of(`${FS}.path_filestat_ext`, (s) => {
    const out = s.room("facts", STAT_BYTES)
    return {
      args: [AT_CWD, 0, ...s.path("/l1"), out, STAT_BYTES],
      tells: () => [s.long(out + 8), s.args.bytes[out + 16], s.long(out + 32)],
      leaves: [BigInt(s.fileAt("/l1")), FT_SYMLINK, BigInt(PASSWD.length)],
    }
  }),
  of(`${WASI}.path_filestat_set_times`, (s) => ({
    args: [AT_CWD, FOLLOW, ...s.path(PASSWD), 5n, 7n, SetTime.ATIME | SetTime.MTIME],
    tells: () => s.world.root.look(PASSWD).times.slice(0, 2),
    leaves: [5n, 7n],
  })),
  of(`${FS}.path_filestat_set_mode`, (s) => ({
    args: [AT_CWD, ...s.path(PASSWD), FOLLOW, 0o604],
    tells: () => s.facts(PASSWD),
    leaves: mode(FT_FILE, 0o604, PASSWD_BYTES),
  })),
  of(`${FS}.path_truncate`, (s) => ({
    args: [AT_CWD, ...s.path(PASSWD), 5n],
    tells: () => s.facts(PASSWD),
    leaves: mode(FT_FILE, 0o644, 5),
  })),
  of(`${FS}.path_statfs`, (s) => {
    const PAGES = 16
    s.world.root.mkdir("/open/disk")
    s.world.root.mount("/open/disk", PAGES)
    const out = s.room("facts", STATFS_BYTES)
    return {
      args: [AT_CWD, FOLLOW, ...s.path("/open/disk"), out, STATFS_BYTES],
      tells: () => [s.word(out + 4), s.long(out + 8)],
      leaves: [4096, BigInt(PAGES)],
    }
  }),
  of(`${FS}.chdir`, (s) => ({
    args: s.path("/home/u"),
    tells: () => {
      const ROOM = 20
      const view = s.told(`${FS}.getcwd`, ROOM + 4, (out) => [out, ROOM, out + ROOM])
      if (typeof view === "number") return view
      return String.fromCharCode(...new Uint8Array(view.buffer, 0, view.getUint32(ROOM, true)))
    },
    leaves: "/home/u",
  })),
  of(`${FS}.inotify_add_watch`, (s) => {
    const fd = s.made(`${FS}.inotify_init1`, Flag.NONBLOCK)
    let made = 0
    return {
      args: [fd, ...s.path("/open"), 0xfff],
      answer: 1,
      tells: () => {
        s.world.root.mkdir(`/open/new${made++}`)
        return wordsIn(s, fd, 256)
      },
      leaves: [1],
    }
  }),
]

const RECORDS: readonly Case[] = [
  of(`${PROC}.prlimit`, (s) => {
    const now = (): unknown =>
      s.toldLongs(`${PROC}.prlimit`, 2, (out) => [ITSELF, Resource.DESCRIPTORS, 0, out])
    const [old, before] = [s.room("old", 16), now()]
    return {
      args: [ITSELF, Resource.DESCRIPTORS, s.args.longs("limits", 20n, 64n), old],
      tells: () => [s.longs(old, 2), now()],
      leaves: [before, [20n, 64n]],
    }
  }),
  of(`${PROC}.signal_mask`, (s) => {
    holdsBack(s, USR1)
    const old = s.room("old", 8)
    return {
      args: [MaskChange.Block, s.args.longs("mask", 1n << 14n), old],
      tells: () => [s.long(old), maskOf(s)],
      leaves: [USR1, [USR1 | (1n << 14n)]],
    }
  }),
  of(`${PROC}.itimer_set`, (s) => {
    const now = (): unknown =>
      secondsOf(
        s.toldLongs(`${PROC}.itimer_get`, 4, (out) => [REAL_TIMER, out]),
        US,
      )
    const [old] = [s.room("old", 32)]
    const [first] = s.given(new Uint8Array(BigInt64Array.of(3000n, 0n, 4000n, 0n).buffer))
    s.well(`${PROC}.itimer_set`, REAL_TIMER, first, 0)
    return {
      args: [REAL_TIMER, s.args.longs("times", 30n, 0n, 500n, 0n), old],
      tells: () => [secondsOf(s.longs(old, 4), US), now()],
      leaves: [
        [3000, 4000],
        [30, 500],
      ],
    }
  }),
  of(`${PROC}.timerfd_settime`, (s) => {
    const fd = s.made(`${PROC}.timerfd_create`, Clock.MONOTONIC, 0)
    const old = s.room("old", 32)
    const now = (): readonly bigint[] | number =>
      s.toldLongs(`${PROC}.timerfd_gettime`, 4, (out) => [fd, out])
    return {
      args: [fd, 0, s.times("times", 100n, 1n, 200n, 2n), old],
      tells: () => {
        const longs = now()
        return [
          s.longs(old, 4),
          typeof longs !== "number" && longs.slice(0, 2),
          secondsOf(longs, NS),
        ]
      },
      leaves: [
        [0n, 0n, 0n, 0n],
        [100n, 1n],
        [100, 200],
      ],
    }
  }),
  of(`${PROC}.timerfd_gettime`, (s) => {
    const fd = s.made(`${PROC}.timerfd_create`, Clock.MONOTONIC, 0)
    const [times] = s.given(new Uint8Array(BigInt64Array.of(100n, 1n, 200n, 0n).buffer))
    s.well(`${PROC}.timerfd_settime`, fd, 0, times, 0)
    const out = s.room("times", 32)
    return {
      args: [fd, out],
      tells: () => [s.longs(out, 2), secondsOf(s.longs(out, 4), NS)],
      leaves: [
        [100n, 1n],
        [100, 200],
      ],
    }
  }),
  of(`${PROC}.signalfd`, (s) => {
    holdsBack(s, HUP | USR1)
    s.world.signals.kill(s.task.pid, Signal.HUP)
    s.world.signals.kill(s.task.pid, USR1_NUMBER)
    // Nothing else is open, so this is the number of the new one.
    return {
      args: [-1, s.args.longs("mask", HUP), Flag.NONBLOCK],
      tells: () => wordsIn(s, 0, SIGNAL_BYTES),
      leaves: [Signal.HUP],
    }
  }),
  of(`${PROC}.epoll_ctl`, (s) => {
    const [reads, writes] = s.pipe()
    s.world.by.write(s.task, writes, new Uint8Array(1))
    const epoll = s.made(`${PROC}.epoll_create1`, 0)
    const event = s.args.record("event", epollEvent(Ready.In, 0x1234_5678_9abcn), [0, 4], [8, 8])
    return {
      args: [epoll, Ctl.ADD, reads, event],
      tells: () => toldBy(s, epoll),
      leaves: [1, Ready.In, 0x1234_5678_9abcn],
    }
  }),
  of(`${FS}.fd_lock`, (s) => {
    const other = s.world.tasks[1]!
    const fd = s.open("/open/a", Access.Read | Access.Write, other)
    const lock = [fd, Command.SET, LockMode.WRITE, Whence.SET, 5n, 10n, undefined] as const
    if (s.world.by.call(other, "fd_lock", ...lock) !== 0) throw new Error("no lock")
    const out = s.room("lock", LOCK_BYTES)
    return {
      args: [s.open("/open/a"), Command.GET, LockMode.WRITE, Whence.SET, 0n, 0n, out],
      tells: () => [s.word(out), s.word(out + 4), s.longs(out + 8, 2)],
      leaves: [LockMode.WRITE, other.pid, [5n, 10n]],
    }
  }),
  of(`${FS}.umask`, (s) => {
    const old = s.room("old")
    return {
      args: [NEW_MASK, old],
      tells: () => [s.word(old), s.processWord(P.Umask)],
      leaves: [OLD_MASK, NEW_MASK],
    }
  }),
  of(`${WASI}.poll_oneoff`, (s) => ready(s)),
  of(`${PROC}.ppoll`, (s) => {
    const call = ready(s)
    return { ...call, args: call.args.concat(s.args.longs("mask", 0n)) }
  }),
]
/** A clock, a pipe to read and one to write. The last two have their answer at once. */
function ready(s: Records): Call {
  const [reads, writes] = s.pipe()
  s.world.by.write(s.task, writes, new Uint8Array(3))
  const bytes = new Uint8Array(3 * Sub.BYTES)
  const view = new DataView(bytes.buffer)
  const clock = { tag: Sub.CLOCK, about: Clock.MONOTONIC, ms: 1000 } as const
  putQuestions(view, 0, [clock, toRead(reads), toWrite(writes)])
  for (const i of [0, 1, 2]) view.setBigUint64(i * Sub.BYTES, BigInt(100 + i), true)
  const about = [0, 1, 2].flatMap((i): [number, number][] => [
    [i * Sub.BYTES + 8, 1],
    [i * Sub.BYTES + 16, 4],
  ])
  // Only what has an answer is asked for its name. When a clock is due only counts when nothing has one.
  about.push([Sub.BYTES, 8], [2 * Sub.BYTES, 8])
  const questions = s.args.record("questions", bytes, ...about)
  const [events, count] = [s.room("events", 3 * Sub.EVENT_BYTES), s.room("count")]
  return {
    args: [questions, events, 3, count],
    tells: () => [
      s.word(count),
      [0, 1, 2].map((i) => {
        const event = s.view(events + i * Sub.EVENT_BYTES, Sub.EVENT_BYTES)
        return [event.getBigUint64(0, true), event.getUint16(8, true), event.getUint8(10)]
      }),
    ],
    leaves: [
      2,
      [
        [101n, 0, Sub.FD_READ],
        [102n, 0, Sub.FD_WRITE],
        [0x7e7e_7e7e_7e7e_7e7en, 0x7e7e, UNTOUCHED],
      ],
    ],
  }
}

/** Calls that only answer. */
const ANSWERS: readonly Case[] = [
  of(`${WASI}.args_sizes_get`, (s) => {
    s.task.argv = { bytes: new TextEncoder().encode("tool\0-x\0"), count: 2 }
    const [count, size] = [s.room("count"), s.room("size")]
    return { args: [count, size], tells: () => [s.word(count), s.word(size)], leaves: [2, 8] }
  }),
  of(`${WASI}.environ_sizes_get`, (s) => {
    s.task.environ = { bytes: new TextEncoder().encode("A=1\0"), count: 1 }
    const [count, size] = [s.room("count"), s.room("size")]
    return { args: [count, size], tells: () => [s.word(count), s.word(size)], leaves: [1, 4] }
  }),
  of(`${WASI}.clock_time_get`, (s) => {
    const out = s.room("time", 8)
    const MINUTE = 60_000
    return {
      args: [Clock.REALTIME, 0n, out],
      tells: () => Math.abs(Number(s.long(out) / US) - Date.now()) < MINUTE,
      leaves: true,
    }
  }),
  of(
    `${WASI}.clock_time_get`,
    (s) => {
      const out = s.room("time", 8)
      return { args: [Clock.PROCESS_CPU, 0n, out], tells: () => s.long(out), leaves: 0n }
    },
    "of a process that has computed nothing",
  ),
  of(`${WASI}.random_get`, (s) => {
    const [ALL, WANTED] = [128, 100]
    const out = s.room("bytes", ALL)
    const untouched = (from: number, to: number): number =>
      s.args.bytes.subarray(out + from, out + to).filter((byte) => byte === UNTOUCHED).length
    return {
      args: [out, WANTED],
      tells: () => [untouched(0, WANTED) < WANTED / 4, untouched(WANTED, ALL)],
      leaves: [true, ALL - WANTED],
    }
  }),
  of(`${WASI}.fd_seek`, (s) => {
    const [fd, out] = [s.open("/open/a"), s.room("position", 8)]
    const now = (): unknown => s.toldLongs(`${WASI}.fd_tell`, 1, (at) => [fd, at])
    return {
      args: [fd, 10n, Whence.SET, out],
      tells: () => [s.long(out), now()],
      leaves: [10n, [10n]],
    }
  }),
  of(`${WASI}.fd_tell`, (s) => {
    const [fd, out] = [s.open("/open/a"), s.room("position", 8)]
    s.world.by.seek(s.task, fd, 11, Whence.SET)
    return { args: [fd, out], tells: () => s.long(out), leaves: 11n }
  }),
  of(`${WASI}.fd_fdstat_get`, (s) => {
    const [fd, out] = [s.open("/open/a"), s.room("facts", FDSTAT_BYTES)]
    s.world.by.setFlags(s.task, fd, FdFlag.APPEND)
    const both = BigInt(RIGHT_READ | RIGHT_WRITE)
    return {
      args: [fd, out],
      tells: () => [s.args.bytes[out], s.view(out, 4).getUint16(2, true), s.long(out + 8) & both],
      leaves: [FT_FILE, FdFlag.APPEND, both],
    }
  }),
  of(`${WASI}.fd_readdir`, (s) => {
    const ROOM = 512
    const fd = s.open("/list", Access.Read)
    const [entries, used] = [s.room("entries", ROOM), s.room("used")]
    return {
      args: [fd, entries, ROOM, 0n, used],
      tells: () => {
        const [bytes, view] = [s.word(used), s.view(entries, ROOM)]
        const names: string[] = []
        for (let at = 0; bytes <= ROOM && at < bytes;) {
          const length = view.getUint32(at + 16, true)
          names.push(s.text(entries + at + 24, length))
          at += 24 + length
        }
        return names.toSorted()
      },
      leaves: [".", "..", "seen"],
    }
  }),
]

const TERMINALS: readonly Case[] = [
  of(`${PROC}.tty_openpt`, (s) => {
    const out = s.room("descriptor")
    return {
      args: [PtyFlag.NOCTTY, out],
      tells: () => typeof sizeOf(s, s.word(out)) !== "number",
      leaves: true,
    }
  }),
  of(
    `${PROC}.tty_ioctl`,
    (s) => {
      const [fd, out] = [terminal(s), s.room("settings", TERMIOS_BYTES)]
      return {
        args: [fd, Ioctl.TCGETS, out],
        tells: () => Array.from(s.args.bytes.slice(out, out + TERMIOS_BYTES)),
        leaves: settingsOf(s, fd),
      }
    },
    "gives the settings",
  ),
  of(
    `${PROC}.tty_ioctl`,
    (s) => {
      const fd = terminal(s)
      const wanted = Uint8Array.from(settingsOf(s, fd) as readonly number[])
      const [LOCAL, KEYS, ECHO, CTRL_X] = [12, 17, 8, 0x18]
      wanted[LOCAL]! ^= ECHO
      wanted[KEYS] = CTRL_X
      return {
        args: [fd, Ioctl.TCSETS, s.args.input("settings", wanted)],
        tells: () => settingsOf(s, fd),
        leaves: Array.from(wanted),
      }
    },
    "takes the settings",
  ),
  of(
    `${PROC}.tty_ioctl`,
    (s) => {
      const fd = terminal(s)
      return {
        args: [fd, Ioctl.TIOCSWINSZ, s.args.words("size", 0x0050_0019, 0)],
        tells: () => sizeOf(s, fd),
        leaves: [0x19, 0x50],
      }
    },
    "takes the size",
  ),
  of(
    `${PROC}.tty_ioctl`,
    (s) => {
      const fd = terminal(s)
      const isLocked = (): unknown => {
        const view = s.told(`${PROC}.tty_ioctl`, 4, (out) => [fd, Ioctl.TIOCGPTLCK, out])
        return typeof view === "number" ? view : view.getInt32(0, true)
      }
      return {
        args: [fd, Ioctl.TIOCSPTLCK, s.args.words("lock", 0)],
        tells: isLocked,
        leaves: 0,
      }
    },
    "opens the lock",
  ),
]
export const terminal = (s: Records): number => s.toldWord(`${PROC}.tty_openpt`, PtyFlag.NOCTTY)
function settingsOf(s: Records, fd: number): unknown {
  const view = s.told(`${PROC}.tty_ioctl`, TERMIOS_BYTES, (out) => [fd, Ioctl.TCGETS, out])
  return typeof view === "number" ? view : Array.from(new Uint8Array(view.buffer))
}
/** Rows and columns. */
function sizeOf(s: Records, fd: number): unknown {
  const view = s.told(`${PROC}.tty_ioctl`, 8, (out) => [fd, Ioctl.TIOCGWINSZ, out])
  return typeof view === "number" ? view : [view.getUint16(0, true), view.getUint16(2, true)]
}

const SOCKETS: readonly Case[] = [
  of(`${NET}.socket`, (s) => {
    const out = s.room("descriptor")
    return {
      args: [Domain.INET4, SocketType.DGRAM, 0, out],
      tells: () =>
        [SocketOption.TYPE, SocketOption.DOMAIN].map((one) => optionOf(s, s.word(out), one)),
      leaves: [[SocketType.DGRAM], [Domain.INET4]],
    }
  }),
  of(`${NET}.bind`, (s) => {
    const fd = s.socket(Domain.INET4, SocketType.STREAM)
    return {
      args: [fd, s.args.input("address", HERE), HERE.length],
      tells: () => s.addressBy(`${NET}.getsockname`, fd),
      leaves: Array.from(HERE),
    }
  }),
  of(
    `${NET}.bind`,
    (s) => {
      const [fd, name] = [s.socket(Domain.UNIX, SocketType.STREAM), unix("/open/socket")]
      return {
        args: [fd, s.args.input("address", name), name.length],
        tells: () => [s.facts("/open/socket"), s.changedNames()],
        leaves: [mode(FT_SOCKET, 0o755), ["+socket"]],
      }
    },
    "to a path",
  ),
  of(`${NET}.connect`, (s) => {
    s.listener(HERE)
    const fd = s.socket(Domain.INET4, SocketType.STREAM)
    return {
      args: [fd, s.args.input("address", HERE), HERE.length],
      tells: () => s.addressBy(`${NET}.getpeername`, fd),
      leaves: Array.from(HERE),
    }
  }),
  of(`${NET}.accept4`, (s) => {
    const listener = s.listener(HERE)
    const client = s.addressBy(`${NET}.getsockname`, s.connectedTo(HERE)) as readonly number[]
    const [address, out] = [s.room("address", 40), s.room("descriptor")]
    const length = s.args.words("length", 40)
    return {
      args: [listener, address, length, 0, out],
      tells: () => [
        s.word(length),
        Array.from(s.args.bytes.slice(address, address + client.length)),
        s.addressBy(`${NET}.getpeername`, s.word(out)),
      ],
      leaves: [client.length, client, client],
    }
  }),
  of(`${NET}.getsockname`, (s) => named(s, s.bound(SocketType.STREAM, HERE))),
  of(`${NET}.getpeername`, (s) => {
    s.listener(HERE)
    return named(s, s.connectedTo(HERE))
  }),
  of(`${NET}.getsockopt`, (s) => {
    const fd = s.socket(Domain.INET4, SocketType.DGRAM)
    const [value, length] = [s.room("value", 8), s.args.words("length", 8)]
    return {
      args: [fd, OptionLevel.SOCKET, SocketOption.TYPE, value, length],
      tells: () => [s.word(value), s.word(value + 4), s.word(length)],
      leaves: [SocketType.DGRAM, 0x7e7e7e7e, 4],
    }
  }),
  ...(
    [
      [SocketOption.KEEPALIVE, Uint32Array.of(1), [1]],
      [SocketOption.LINGER, Uint32Array.of(1, 3), [1, 3]],
      [SocketOption.RCVTIMEO, BigInt64Array.of(7n, 0n), [7, 0, 0, 0]],
    ] as const
  ).map(([option, value, leaves]) =>
    of(
      `${NET}.setsockopt`,
      (s) => {
        const fd = s.socket(Domain.INET4, SocketType.STREAM)
        const at = s.args.input("value", new Uint8Array(value.buffer))
        return {
          args: [fd, OptionLevel.SOCKET, option, at, value.byteLength],
          tells: () => optionOf(s, fd, option, value.byteLength),
          leaves,
        }
      },
      SocketOption[option],
      // Linux says EFAULT. Here such a value is as wrong as one that is too short.
      INVAL,
    ),
  ),
  of(`${NET}.send`, (s) => {
    const inbox = s.listener(HERE)
    const fd = s.connectedTo(HERE)
    const other = s.toldWord(`${NET}.accept4`, inbox, 0, 0, 0)
    const sent = s.room("sent")
    return {
      args: [fd, s.args.payload("bytes", new TextEncoder().encode("hello")), 5, 0, sent],
      tells: () => [s.word(sent), received(s, other, 8)],
      leaves: [5, "hello"],
    }
  }),
  of(`${NET}.sendto`, (s) => {
    const [inbox, fd] = [s.bound(SocketType.DGRAM, HERE), s.socket(Domain.INET4, SocketType.DGRAM)]
    const bytes = s.args.payload("bytes", new TextEncoder().encode("hello"))
    const [address, sent] = [s.args.input("address", HERE), s.room("sent")]
    return {
      args: [fd, bytes, 5, 0, address, HERE.length, sent],
      tells: () => [s.word(sent), received(s, inbox, 8)],
      leaves: [5, "hello"],
    }
  }),
]
function named(s: Records, fd: number): Call {
  const [address, length] = [s.room("address", 40), s.args.words("length", 40)]
  return {
    args: [fd, address, length],
    tells: () => [
      s.word(length),
      Array.from(s.args.bytes.slice(address, address + HERE.length)),
      s.args.bytes[address + HERE.length],
    ],
    leaves: [HERE.length, Array.from(HERE), UNTOUCHED],
  }
}
/** The words of an option, or an errno. */
function optionOf(s: Records, fd: number, option: SocketOption, bytes = 4): unknown {
  const [length] = s.given(new Uint8Array(Uint32Array.of(bytes).buffer))
  const args = [fd, OptionLevel.SOCKET, option]
  const view = s.told(`${NET}.getsockopt`, bytes, (out) => args.concat(out, length))
  if (typeof view === "number") return view
  return Array.from({ length: bytes / 4 }, (_, i) => view.getInt32(i * 4, true))
}

export const CASES = NAMES.concat(RECORDS, ANSWERS, TERMINALS, SOCKETS)
