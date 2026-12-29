/**
 * Where paths through `/proc` lead, what its links say and its directories have, and what `open` and the calls that change files or
 * their names do there, in Rust and in TypeScript, on the same tables. The paths, the processes and who asks are random. In a process:
 * `LAB_CORE=rust-checked bun packages/waffle/tests/kernel/core/proc-names.ts [SEEDS]`.
 */
import { positiveCount } from "./counts.ts"
import { parkPlacement } from "../../../kernel/abi/placement.ts"
import { FdFlag, Open, SetTime, Whence } from "../../../kernel/abi/wire.ts"
import type { Calls } from "../../../kernel/abi/calls.ts"
import type { RustCore } from "../../../kernel/core/core.ts"
import { makePlace, type Place } from "../../../kernel/worker/program.ts"
import { Errno as FileErrno } from "../../../kernel/core-ts/files/src/store.ts"
import { COMPUTED } from "../../../kernel/core-ts/files/src/shared/layout.ts"
import { FileSystem } from "../../../kernel/core-ts/combined/devices.ts"
import { MAX_FDS } from "../../../kernel/core-ts/combined/kernel/layout.ts"
import { ENTRIES, Entry } from "../../../kernel/core-ts/late/proc.ts"
import { correctBlocks } from "../blocks.ts"
import { Errno, FOLLOW, Head, P, STAT_BYTES, type Task } from "../core.ts"
import { clearOpenedNames, copyOf, differences, restore, tablesOf } from "../compared-tables.ts"
import { AT_CWD, broken, clock, stopClock, type World } from "../world.ts"
import { CheckedCore } from "./checked.ts"
import { coreFile } from "./files.ts"
import { Dice } from "./dice.ts"
import { asText, NOBODY, Scene } from "./proc-scene.ts"
import { checkStores, saveReached, strayStores } from "./store-check.ts"
import { chooseCore } from "./version.ts"

const SEEDS = positiveCount(process.argv[2] ?? 60, "seed count")
const PATHS = 200
const LISTS = 10
const OPENS = 20
/** For these all tables are compared, which takes longer. */
const CHANGES = 24
const GUEST_PAGES = 2
/** Where the paths of a call are, what it answers, and the bytes that it brings. */
const PATHS_AT = [1024, 8192] as const
const OUT_AT = 16_384
const BUFFER_AT = 20_480
const MOST_ROOM = 40_000
const UNTOUCHED = 0xee
const [RIGHT_TO_READ, RIGHT_TO_WRITE] = [0x2, 0x40] as const
const [FILE_MODE, DIRECTORY_MODE] = [0o644, 0o700] as const
const OPEN_FILES = 6
const SIZES = [0n, 5n, -1n, 1n << 60n] as const
const TIMES = [5_000_000_000n, 7_000_000_000n] as const
const WHENCES = 4
const ANY_ACCESS = 8
const WASI = "wasi_snapshot_preview1"
const FS = "runtime_fs"
const MODULES = {
  path_filestat_ext: FS,
  path_open_mode: FS,
  path_access: FS,
  path_truncate: FS,
  path_filestat_set_mode: FS,
  path_filestat_set_times: WASI,
  fd_filestat_ext: FS,
  fd_filestat_set_mode: FS,
  fd_filestat_set_times: WASI,
  fd_filestat_set_size: WASI,
  fd_seek: WASI,
  chdir: FS,
  fchdir: FS,
  path_create_directory_mode: FS,
  getcwd: FS,
  path_readlink: WASI,
  fd_readdir: WASI,
  path_remove_directory: WASI,
  path_unlink_file: WASI,
  path_symlink: WASI,
  path_link: WASI,
  path_rename: WASI,
} as const
type Name = keyof typeof MODULES
type Arg = number | bigint

const START = ["/proc", "/proc/self", "/proc/self/fd", "/proc/self/task", "/dev/fd", "/dev/stdin"]
const NAMES = [
  ["self", "cpuinfo", "loadavg", "meminfo", "stat", "uptime", "sys", "kernel", "osrelease"],
  ["pid_max", "cmdline", "comm", "cwd", "exe", "fd", "root", "statm", "status", "task"],
  [".", "..", "0", "1", "2", "3", "4", "5", "01", "1023", "1024", "2048", "524287", "999999999"],
  ["1000000000", "4294967297", "-1", "none", "statu", "statuss", "", "", "x".repeat(255)],
  ["x".repeat(256), "etc", "passwd", "home", "u", "file", "proc", "l1", "homel", "open"],
].flat()
/** What a process may run, or have open, or work in. */
const PROGRAMS = ["/bin/tool", "/l1", "/nowhere", "/loop1", "/homel/file", "/proc/self/exe", "/"]
const OPENED = ["/etc", "/open/a", "/homel", "/proc", "/proc/self", "/proc/uptime", "/dev/null"]
const LISTED = ["/proc", "/proc/self", "/proc/self/fd", "/proc/self/task", "/proc/sys/kernel"]
const PLACES = ["/", "/etc", "/homel/pub", "/proc/self", "/proc/self/fd", "/proc"]

/** What a call has answered, first in TypeScript and then in Rust. */
interface Answers {
  readonly want: string
  readonly got: string
  /** The numbers of all threads but the first of each process. */
  readonly threads: ReadonlySet<string>
  /** Those of the processes that have the user of whoever asks, and another group. */
  readonly inOtherGroups: ReadonlySet<string>
  readonly isByRoot: boolean
}
/** How `readdir` counts `..`. What comes later has a higher number. */
const DOTS = 2
const errnoOf = (answer: string): number => Number.parseInt(answer)
/** Those that a listing doesn't count as Linux does, or that nobody could write. */
const MODES_AND_LINKS: ReadonlySet<number> = new Set([
  Entry.TASKS,
  Entry.SYS,
  Entry.SYS_KERNEL,
  Entry.PID_MAX,
])
type Part = readonly [from: number, to: number]
/** Where `stat` tells the number of a file, how many names it has, its mode, and whose it is. */
const [NUMBER, LINKS, MODE, OWNERS]: readonly Part[] = [
  [8, 16],
  [24, 32],
  [68, 72],
  [72, 80],
]
const PIPE_TIMES: Part = [40, 64]
const STATS: ReadonlySet<Name> = new Set<Name>(["path_filestat_ext", "fd_filestat_ext"])
const bytesOfStat = (answer: string): string => {
  const [, text = '""'] = /^\d+ ("(?:[^"\\]|\\.)*")/.exec(answer) ?? []
  return JSON.parse(text) as string
}
/** What the mode lets anybody do. */
function permissionsIn(answer: string): number {
  const mode = Uint8Array.from(bytesOfStat(answer).slice(...MODE!), (byte) => byte.charCodeAt(0))
  return mode.length < 4 ? -1 : new DataView(mode.buffer).getUint32(0, true)
}
/** Which file of `/proc` that is. */
function entryOf(answer: string): number {
  const inode = Uint8Array.from(bytesOfStat(answer).slice(8, 12), (byte) => byte.charCodeAt(0))
  return inode.length < 4
    ? -1
    : (new DataView(inode.buffer).getUint32(0, true) - COMPUTED) % ENTRIES
}
/** Whether `stat` tells the same in both, but for these parts. */
function tellsSame({ got, want }: Answers, ...parts: readonly Part[]): boolean {
  const [one, other] = [got, want].map((answer) =>
    parts.reduce(
      (bytes, [from, to]) => bytes.slice(0, from) + "_".repeat(to - from) + bytes.slice(to),
      bytesOfStat(answer),
    ),
  )
  return one !== "" && one === other
}
/** Whether a path of the call, or that by which its file was opened, goes through the directory of one of these. */
const goesThrough = ({ paths = [], opened = "" }: Attempt, numbers: ReadonlySet<string>): boolean =>
  paths.concat(opened).some((path) => path.split("/").some((part) => numbers.has(part)))
const isOfThread = (attempt: Attempt, { threads }: Answers): boolean =>
  goesThrough(attempt, threads)
/** Whether a link would have said more, if there had been room. */
function isCut(answer: string, room: number): boolean {
  const [text = '""'] = /"(?:[^"\\]|\\.)*"$/.exec(answer) ?? []
  return (JSON.parse(text) as string).length === room
}
const [ENTRY_BYTES, NUMBER_AT, NAME_BYTES_AT] = [24, 8, 16] as const
const LAST_TEXT = /"(?:[^"\\]|\\.)*"$/
/** What `readdir` has written. */
function listIn(answer: string): Uint8Array {
  const [text = '""'] = LAST_TEXT.exec(answer) ?? []
  return Uint8Array.from(JSON.parse(text) as string, (byte) => byte.charCodeAt(0))
}
const wordAt = (list: Uint8Array, at: number): number =>
  at + 4 <= list.length ? new DataView(list.buffer).getUint32(at, true) : 0
/** Where each of its names begins, with what is told about it. */
function* entriesOf(list: Uint8Array): Generator<number> {
  for (let at = 0; at < list.length; at += ENTRY_BYTES + wordAt(list, at + NAME_BYTES_AT)) yield at
}
/** The same without the numbers of `.` and `..`. */
function withoutDots(answer: string): string {
  const list = listIn(answer)
  for (const at of entriesOf(list))
    if (wordAt(list, at) <= DOTS) list.fill(0, at + NUMBER_AT, at + NAME_BYTES_AT)
  return answer.replace(LAST_TEXT, () => asText(list))
}
/** Its names. The last can be cut. */
function namesIn(answer: string): string[] {
  const list = listIn(answer)
  return Array.from(entriesOf(list), (at) => {
    const from = at + ENTRY_BYTES
    return asText(list.subarray(from, from + wordAt(list, at + NAME_BYTES_AT)))
  })
}
/** Whether a path is that of a link to an open file. */
const IS_OPEN_FILE = /\/fd\/+(?:\.\/+)*\d+$|\/std\w+$/
/** Whether a path is that of a link to a file, a program or a directory. */
const LEADS_ON = /\/fd\/+(?:\.\/+)*\d+$|\/dev\/+(?:fd|std\w+)$|\/(?:exe|cwd|root|self)$/
const BOTH_NOW: number = SetTime.ATIME_NOW | SetTime.MTIME_NOW
const SETS_TIMES: ReadonlySet<Name> = new Set<Name>([
  "path_filestat_set_times",
  "fd_filestat_set_times",
])
/** Where Rust is right and TypeScript wasn't. */
const REPAIRED: Readonly<Record<string, (attempt: Attempt, answers: Answers) => boolean>> = {
  "a name behind a pipe": ({ paths = [] }) =>
    paths.some((path) => /\/fd\/+(?:\.\/+)*\d+\/|\/std\w+\//.test(path)),
  // Linux has that rule as `protected_hardlinks`.
  "a second name for a file of somebody else": ({ name }, { got }) =>
    name === "path_link" && errnoOf(got) === Errno.PERM,
  // As the rules of `ptrace` say. TypeScript looks only at the user.
  "a link of a process that has the same user and another group": (
    attempt,
    { got, inOtherGroups },
  ) => errnoOf(got) === Errno.ACCES && goesThrough(attempt, inOtherGroups),
  "a thread under its own number": (attempt, answers) => {
    const errno = errnoOf(answers.want)
    const isMissing = errno === Errno.NOENT
    const isNoList =
      errno === Errno.NOTDIR && (attempt.name === "fd_readdir" || attempt.name === "fchdir")
    return (isMissing || isNoList) && isOfThread(attempt, answers)
  },
  "whose the directory of a thread is": (attempt, answers) =>
    STATS.has(attempt.name) && isOfThread(attempt, answers) && tellsSame(answers, LINKS!, OWNERS!),
  "a thread that was found under another one": (attempt, answers) =>
    attempt.name === "fd_filestat_ext" &&
    isOfThread(attempt, answers) &&
    entryOf(answers.want) >= Entry.FD + MAX_FDS,
  "the arguments of a process that has ended": ({ paths = [] }, { want }) =>
    errnoOf(want) === Errno.NOENT && paths.some((path) => path.includes("/cmdline")),
  "the arguments of a process that has ended, in a list": ({ name }, { got, want }) => {
    if (name !== "fd_readdir") return false
    const [more, less] = [namesIn(got), namesIn(want)]
    const others = more.filter((one) => one !== "cmdline")
    return others.length < more.length && less.join("/").startsWith(others.join("/"))
  },
  "how many names a directory has, and who may write a file": ({ name }, answers) =>
    STATS.has(name) &&
    MODES_AND_LINKS.has(entryOf(answers.want)) &&
    tellsSame(answers, LINKS!, MODE!),
  "the numbers of a mounted directory in a list, which are those that `stat` tells": (
    { name },
    { got, want },
  ) => name === "fd_readdir" && withoutDots(got) === withoutDots(want),
  // TypeScript only looks whether somebody could run it.
  "who may read or write a file": ({ name }, { got, want }) =>
    name === "path_access" && errnoOf(got) === Errno.ACCES && errnoOf(want) === 0,
  // It looks at the link itself, and says that nobody can run one. That is wrong also when the link is meant.
  "who may use a link, or what it leads to": ({ name, paths = [] }, { got, want }) =>
    name === "path_access" &&
    LEADS_ON.test(paths[0]!) &&
    errnoOf(got) === 0 &&
    errnoOf(want) === Errno.ACCES,
  "a descriptor that has only a name": ({ isNameOnly = false }, { got }) =>
    isNameOnly && errnoOf(got) === Errno.BADF,
  // TypeScript looks for it with the rights of whoever asks, and says that it is gone where those end.
  "the program of a process, in a directory of somebody else": (
    { name, paths = [], args },
    { got, want },
  ) =>
    name === "path_readlink" &&
    paths[0]!.includes("exe") &&
    (/ \(d?e?l?e?t?e?d?\)?"$/.test(want) || isCut(want, Number(args[4]))) &&
    errnoOf(got) === 0,
  "no room for what a link says": ({ name, args }, { got }) =>
    name === "path_readlink" && args[4] === 0 && errnoOf(got) === Errno.INVAL,
  "a text that has no end": ({ name, args }, { got, want }) =>
    name === "fd_seek" &&
    args[2] === Whence.END &&
    errnoOf(want) === 0 &&
    errnoOf(got) === Errno.INVAL,
  "the number of a pipe": ({ name }, { got, want }) =>
    name === "path_readlink" &&
    [got, want].every((answer) => /"pipe:(\[\d*\]?)?"$/.test(answer)) &&
    errnoOf(got) === errnoOf(want),
  // TypeScript reports zero for the times, and numbers the ends separately in fstat.
  "the number and times of a pipe": ({ name }, answers) => {
    if (!STATS.has(name) || bytesOfStat(answers.got).charCodeAt(0) !== FileSystem.PIPES)
      return false
    if (name === "fd_filestat_ext") return tellsSame(answers, NUMBER!, PIPE_TIMES)
    return tellsSame(answers, PIPE_TIMES)
  },
  // Linux says so before it asks who may change the directory, or work there.
  "something that is no directory, where the caller may do nothing": (
    { name, paths: [path = ""] = [] },
    { got, want },
  ) =>
    ((name === "path_unlink_file" && path.endsWith("/")) ||
      (name === "chdir" && IS_OPEN_FILE.test(path))) &&
    errnoOf(got) === Errno.NOTDIR &&
    errnoOf(want) === Errno.ACCES,
  // Linux finds both directories first, and says when they are on two volumes. Then it looks at the last names.
  "a last name that is too long, in a `rename` that can't be": ({ name }, { got, want }) =>
    name === "path_rename" &&
    errnoOf(want) === FileErrno.NAMETOOLONG &&
    (errnoOf(got) === FileErrno.XDEV || errnoOf(got) === FileErrno.NOENT),
  // With O_CREAT, Linux refuses the trailing slash before checking the final name.
  "creating a file with a trailing slash under /proc/self/fd": (
    { name, args, paths = [] },
    { got, want },
  ) =>
    name === "path_open_mode" &&
    (Number(args[4]) & Open.CREAT) !== 0 &&
    /^\/proc\/self\/fd\/+[^/]{256,}\/+$/.test(paths[0]!) &&
    errnoOf(got) === Errno.ISDIR &&
    errnoOf(want) === FileErrno.NAMETOOLONG,
  "a link that nobody follows is no directory": ({ name }, { got, want }) =>
    name === "path_open_mode" && errnoOf(got) === Errno.NOTDIR && errnoOf(want) === Errno.LOOP,
  // The name of a descriptor that is open on a link leads to that one.
  "the mode of a link itself": ({ name, paths = [], args }, { got }) =>
    name === "path_filestat_set_mode" &&
    (args[3] === 0 || IS_OPEN_FILE.test(paths[0]!)) &&
    errnoOf(got) === FileErrno.NOTSUP,
  // Its owner hears no error, as on Linux. That of `/proc/self` is root. TypeScript says that nobody can change anything in `/proc`.
  "the times of a link itself": ({ name, paths = [], args }, { got, want, isByRoot }) =>
    name === "path_filestat_set_times" &&
    LEADS_ON.test(paths[0]!) &&
    (isByRoot || args.at(-1) === BOTH_NOW || !paths[0]!.endsWith("/self")) &&
    (args[1] === 0 || IS_OPEN_FILE.test(paths[0]!)) &&
    [0, Errno.ACCES].includes(errnoOf(got)) &&
    errnoOf(want) === Errno.PERM,
  // The link of such a descriptor lets nobody do anything.
  "the link of a descriptor that has only a name": ({ name }, answers) =>
    STATS.has(name) &&
    entryOf(answers.want) >= Entry.FD &&
    permissionsIn(answers.got) === 0 &&
    tellsSame(answers, MODE!),
  // Whoever may write a file can only give it the time that it is.
  "a time that somebody else gives": ({ name, args }, { got, want }) =>
    name === "path_filestat_set_times" &&
    args.at(-1) !== BOTH_NOW &&
    errnoOf(got) === Errno.PERM &&
    errnoOf(want) === Errno.ACCES,
  // Linux doesn't even look for the file then.
  "a call that sets no time": ({ name, args }, { got }) =>
    SETS_TIMES.has(name) && args.at(-1) === 0 && errnoOf(got) === 0,
  "the size of a pipe": ({ name, paths = [] }, { got }) =>
    name === "path_truncate" && IS_OPEN_FILE.test(paths[0]!) && errnoOf(got) === Errno.INVAL,
  "through the directory of a process that is gone": (_attempt, { got, want }) =>
    errnoOf(got) === Errno.SRCH && [0, Errno.NOENT, Errno.ACCES].includes(errnoOf(want)),
  "root may write the highest number": ({ name, paths = [] }, { got, want }) =>
    name === "path_open_mode" &&
    paths[0]!.includes("pid_max") &&
    errnoOf(want) === Errno.ACCES &&
    errnoOf(got) === 0,
}

const wrong: string[] = []
const seen = new Map<string, number>()
let repaired = 0

/** The calls of a program, with the core in Rust beside it or without. */
class Side {
  private readonly place: Place
  constructor(
    private readonly world: World,
    private readonly core?: RustCore,
  ) {
    const placement = parkPlacement(world.calls as Calls<Task>, () => {
      throw new Error("nothing has to wait here")
    })
    const wanted = Object.entries(MODULES).map(([name, module]) => ({ module, name }))
    const outside = { initial: GUEST_PAGES, maximum: GUEST_PAGES }
    this.place = makePlace({ wanted, outside }, world.calls, placement, core)
    this.place.guest.bind(this.place.memory!)
  }
  /** The errno, and all that the call has written. */
  call(task: Task, { name, paths = [], args }: Attempt): string {
    const { place } = this
    const { bytes } = place.guest
    bytes.fill(UNTOUCHED, OUT_AT, BUFFER_AT + MOST_ROOM)
    paths.forEach((path, i) => {
      for (let at = 0; at < path.length; at++) bytes[PATHS_AT[i]! + at] = path.charCodeAt(at)
    })
    place.seat.proc = task
    place.beside?.enter(task.slot)
    const by = place.imports[MODULES[name]]![name] as unknown as (...args: readonly Arg[]) => number
    const errno = by(...args)
    if (!this.core) correctBlocks(this.world.files, place.memory!, name, args, errno)
    return `${errno} ${this.written(OUT_AT, BUFFER_AT)} ${this.written(BUFFER_AT, BUFFER_AT + MOST_ROOM)}`
  }
  private written(from: number, to: number): string {
    const all = this.place.guest.bytes.subarray(from, to)
    let end = all.length
    while (end > 0 && all[end - 1] === UNTOUCHED) end--
    return JSON.stringify(asText(all.subarray(0, end)))
  }
}
/** A call that both sides make. */
interface Attempt {
  readonly name: Name
  /** Its descriptor has only the name of a file, from an `open` with `O_PATH`. */
  readonly isNameOnly?: boolean
  /** The path by which its file was opened. */
  readonly opened?: string
  readonly paths?: readonly string[]
  readonly args: readonly Arg[]
}
const show = ({ name, paths = [], opened = "", args }: Attempt): string =>
  `${name}(${paths.concat(opened).join(" ")}; ${args.join()})`
/** To set the times, TypeScript opens a file and closes it again, which changes the list of free handles. */
const isOfHandles = ({ name }: Attempt, change: string): boolean =>
  name === "path_filestat_set_times" &&
  [Head.HANDLE_FREE, Head.HANDLE_HIGH].some((word) =>
    change.startsWith(`store head 0, word ${word}:`),
  )
/** Where a path is, and how long it is. */
const at = (path: string, index = 0): [number, number] => [PATHS_AT[index]!, path.length]

class Names extends Scene {
  private readonly typescript: Side
  private readonly rust: Side
  constructor(dice: Dice) {
    super(dice)
    const { world } = this.h
    this.typescript = new Side(world)
    this.rust = new Side(world, world.kernel.core as RustCore | undefined)
    for (const task of this.tasks) this.furnish(task)
  }
  /** Gives a process a program, a directory to work in and open files. */
  private furnish(task: Scene["tasks"][number]): void {
    const { dice, h } = this
    const { by, kernel, seat } = h.world
    const path = dice.of(PROGRAMS)
    kernel.commands.runs(task.slot, { path, args: new Uint8Array(4), name: path })
    if (!this.lives(task)) return
    seat.proc = task
    by.chdir(task, dice.of(PLACES))
    for (let count = dice.below(OPEN_FILES); count > 0; count--)
      if (dice.rarely(4)) by.pipe(task, 0)
      else h.open(dice.of(OPENED), { write: dice.rarely(5) })
  }
  private lives({ slot, pid }: Scene["tasks"][number]): boolean {
    const { kernel, calls } = this.h.world
    return kernel.proc(slot, P.Pid) === pid && !calls.proc.isZombie(slot)
  }
  private path(): string {
    const { dice } = this
    const { kernel } = this.h.world
    const pids = this.rows().map((row) => kernel.proc(row, P.Pid))
    const start = (): string => {
      if (dice.rarely(2)) return dice.of(START)
      const pid = dice.rarely(9) ? NOBODY : dice.of(pids)
      return dice.rarely(3) ? `/proc/${dice.of(pids)}/task/${pid}` : `/proc/${pid}`
    }
    let path = start()
    for (let count = dice.below(5); count > 0; count--)
      path += `/${dice.rarely(6) ? dice.of(pids) : dice.of(NAMES)}`
    if (dice.rarely(8)) path += "/"
    return dice.rarely(12) ? path.slice(1) : path
  }

  // What a call only looks at

  private look(): Attempt {
    const { dice } = this
    const path = this.path()
    if (dice.rarely(40)) return { name: "getcwd", args: [BUFFER_AT, this.room(), OUT_AT] }
    if (dice.rarely(3)) {
      const link = dice.rarely(3) ? path : `/proc/${this.somebody()}/${this.linkName()}`
      const to = [BUFFER_AT, this.room(), OUT_AT] as const
      return { name: "path_readlink", paths: [link], args: [AT_CWD, ...at(link), ...to] }
    }
    const flags = dice.rarely(3) ? 0 : FOLLOW
    if (dice.rarely(5)) {
      const args = [AT_CWD, ...at(path), dice.below(ANY_ACCESS), flags]
      return { name: "path_access", paths: [path], args }
    }
    const args = [AT_CWD, flags, ...at(path), OUT_AT, STAT_BYTES]
    return { name: "path_filestat_ext", paths: [path], args }
  }
  private somebody(): string {
    const { dice } = this
    const { kernel } = this.h.world
    return dice.rarely(2)
      ? "self"
      : String(kernel.proc(dice.of(this.rows()), P.Pid) + (dice.rarely(9) ? 1 : 0))
  }
  private linkName(): string {
    const { dice } = this
    return dice.rarely(2) ? dice.of(["cwd", "exe", "root"]) : `fd/${dice.below(OPEN_FILES + 3)}`
  }
  private room(): number {
    const { dice } = this
    return dice.rarely(3) ? dice.below(200) : MOST_ROOM
  }
  private list(fd: number): Attempt {
    const { dice } = this
    const cookie = dice.rarely(2) ? 0 : dice.below(400)
    return { name: "fd_readdir", args: [fd, BUFFER_AT, this.room(), BigInt(cookie), OUT_AT] }
  }

  // What may change something

  /** An `open` with random flags. */
  private opening(): Attempt {
    const { dice } = this
    const path = this.path()
    const some = [Open.CREAT, Open.DIRECTORY, Open.EXCL, Open.TRUNC, Open.PATH, Open.CLOEXEC]
    const flags = some.filter(() => dice.rarely(4)).reduce((all, flag) => all | flag, 0)
    const follow = dice.rarely(4) ? 0 : FOLLOW
    const rights = (dice.rarely(5) ? 0 : RIGHT_TO_READ) | (dice.rarely(3) ? RIGHT_TO_WRITE : 0)
    const fdFlags = dice.rarely(9) ? FdFlag.APPEND : 0
    const how = [flags, BigInt(rights), 0n, fdFlags, FILE_MODE, OUT_AT] as const
    return { name: "path_open_mode", paths: [path], args: [AT_CWD, follow, ...at(path), ...how] }
  }
  /** A call that would change a file, if anybody could change one of `/proc`. */
  private changeFile(): Attempt {
    const { dice } = this
    const path = this.path()
    const paths = [path]
    const flags = dice.rarely(3) ? 0 : FOLLOW
    const times = [...TIMES, this.whichTimes()] as const
    return dice.of<Attempt>([
      { name: "path_filestat_set_mode", paths, args: [AT_CWD, ...at(path), flags, FILE_MODE] },
      { name: "path_filestat_set_times", paths, args: [AT_CWD, flags, ...at(path), ...times] },
      { name: "path_truncate", paths, args: [AT_CWD, ...at(path), dice.of(SIZES)] },
      { name: "chdir", paths, args: at(path) },
    ])
  }
  private whichTimes(): number {
    const { ATIME, ATIME_NOW, MTIME, MTIME_NOW } = SetTime
    return this.dice.of([0, ATIME, ATIME | MTIME, ATIME_NOW | MTIME_NOW, ATIME | MTIME_NOW])
  }
  /** One that is for an open file. */
  private useOpen(fd: number): Attempt {
    const { dice } = this
    return dice.of<Attempt>([
      { name: "fd_filestat_ext", args: [fd, OUT_AT, STAT_BYTES] },
      { name: "fd_seek", args: [fd, BigInt(dice.below(9) - 4), dice.below(WHENCES), OUT_AT] },
      { name: "fd_filestat_set_mode", args: [fd, FILE_MODE] },
      { name: "fd_filestat_set_times", args: [fd, ...TIMES, this.whichTimes()] },
      { name: "fd_filestat_set_size", args: [fd, dice.of(SIZES)] },
      { name: "fchdir", args: [fd] },
    ])
  }
  /** A call that would change names, if anybody could change those of `/proc`. */
  private change(): Attempt {
    const { dice } = this
    const path = this.path()
    const one = { paths: [path], args: [AT_CWD, ...at(path)] }
    const other = dice.rarely(2) ? this.path() : dice.of(["/open/new-name", "/home/u/file", "x"])
    const paths = dice.rarely(2) ? [path, other] : [other, path]
    const [from, to] = [at(paths[0]!), at(paths[1]!, 1)]
    return dice.of<Attempt>([
      { name: "path_create_directory_mode", paths: [path], args: [...one.args, DIRECTORY_MODE] },
      { name: "path_remove_directory", ...one },
      { name: "path_unlink_file", ...one },
      { name: "path_symlink", paths: ["to", path], args: [...at("to"), AT_CWD, ...at(path, 1)] },
      { name: "path_link", paths, args: [AT_CWD, 0, ...from, AT_CWD, ...to] },
      { name: "path_rename", paths, args: [AT_CWD, ...from, AT_CWD, ...to] },
    ])
  }

  /** Makes a call in Rust, and notes whether that needed TypeScript. */
  private inRust(attempt: Attempt, want: string): string {
    const { core } = this.h.world.kernel
    const tally = core instanceof CheckedCore ? core.tally.calls[attempt.name] : undefined
    const missed = tally?.missed
    const got = this.rust.call(this.h.task, attempt)
    const by = tally && tally.missed === missed ? "in Rust" : "in TypeScript"
    const kind = `${attempt.name} ${want.split(" ")[0]} ${by}`
    seen.set(kind, (seen.get(kind) ?? 0) + 1)
    return got
  }
  private isRight(got: string, want: string, attempt: Attempt): boolean {
    const expected = this.pipeChmodResult(attempt, want)
    if (expected !== undefined) {
      if (errnoOf(got) === expected) repaired++
      else wrong.push(`${show(attempt)} for ${this.h.task.pid}: ${got} instead of ${expected}`)
      return false
    }
    if (got === want) return true
    const { inOtherGroups, threads } = this
    const isByRoot = this.h.world.kernel.proc(this.h.task.slot, P.Uid) === 0
    const answers = { got, want, threads, inOtherGroups, isByRoot }
    if (Object.values(REPAIRED).some((is) => is(attempt, answers))) repaired++
    else wrong.push(`${show(attempt)} for ${this.h.task.pid}:\n  ${got}\n  instead of\n  ${want}`)
    return false
  }
  private get threads(): ReadonlySet<string> {
    const { kernel } = this.h.world
    const others = this.rows().filter((row) => kernel.proc(row, P.Home) !== row)
    return new Set(others.map((row) => String(kernel.proc(row, P.Pid))))
  }
  private get inOtherGroups(): ReadonlySet<string> {
    const { kernel } = this.h.world
    const { slot } = this.h.task
    const [user, group] = [kernel.proc(slot, P.Uid), kernel.proc(slot, P.Gid)]
    const others = this.rows().filter(
      (row) => kernel.proc(row, P.Uid) === user && kernel.proc(row, P.Gid) !== group,
    )
    return new Set(others.map((row) => String(kernel.proc(row, P.Pid))))
  }
  private compare(attempt: Attempt): void {
    const want = this.typescript.call(this.h.task, attempt)
    this.isRight(this.inRust(attempt, want), want, attempt)
  }
  /** Makes a call in both, each on the same tables, and compares what they have changed. */
  private act(attempt: Attempt): void {
    const { h } = this
    if (this.opensPipe(attempt)) {
      this.inRust(attempt, "of a pipe")
      repaired++
      return
    }
    const live = tablesOf(h.world)
    const before = copyOf(live)
    const want = this.typescript.call(h.task, attempt)
    const after = copyOf(live)
    restore(live, before)
    const got = this.inRust(attempt, want)
    if (!this.isRight(got, want, attempt)) return void restore(live, before)
    const now = copyOf(live)
    for (const tables of [after, now]) clearOpenedNames(tables)
    const changes = differences(after, now, true).filter((text) => !isOfHandles(attempt, text))
    if (changes.length > 0)
      wrong.push(`${show(attempt)} for ${h.task.pid}: ${changes.slice(0, 5).join()}`)
  }
  /** TypeScript denies chmod even on the caller's own pipe. Check the target and owner before accepting the difference. */
  private pipeChmodResult({ name, paths = [], args }: Attempt, want: string): number | undefined {
    if (name !== "path_filestat_set_mode" || args[3] !== FOLLOW || errnoOf(want) !== Errno.ACCES)
      return undefined
    const path = paths[0]
    if (!path || !IS_OPEN_FILE.test(path)) return undefined
    const owner = this.pipeOwner(path)
    if (owner === undefined) return undefined
    const uid = this.h.world.kernel.proc(this.h.task.home, P.Uid) >>> 0
    return uid === 0 || uid === owner ? 0 : Errno.PERM
  }
  /** TypeScript gives the same open file again then. What Rust does is in `proc-itself.ts`. */
  private opensPipe({ name, paths: [path = ""] = [], args }: Attempt): boolean {
    return name === "path_open_mode" && args[1] === FOLLOW && this.pipeOwner(path) !== undefined
  }
  private pipeOwner(path: string): number | undefined {
    const file = this.h.world.by.stat(this.h.task, AT_CWD, path, true)
    if (typeof file === "number" || file.dev !== FileSystem.PIPES) return undefined
    return file.uid
  }
  private listSome(): void {
    const { dice, h } = this
    const { by } = h.world
    const path = dice.rarely(3) ? this.path() : dice.of(LISTED)
    const fd = h.open(path, { flags: Open.DIRECTORY })
    if (fd < 0) return
    for (let count = 0; count < 4; count++) this.compare({ ...this.list(fd), opened: path })
    by.close(h.task, fd)
  }
  private useSome(): void {
    const { dice, h } = this
    const path = dice.rarely(2) ? this.path() : dice.of(["/proc/self/comm", "/proc/stat"])
    const how = { flags: dice.rarely(5) ? Open.PATH : 0, write: dice.rarely(2) }
    const fd = h.open(path, how)
    if (fd < 0) return
    const isNameOnly = how.flags === Open.PATH
    for (let count = 0; count < 3; count++)
      this.act({ ...this.useOpen(fd), isNameOnly, opened: path })
    h.world.by.close(h.task, fd)
  }
  private changeSome(): void {
    const { dice } = this
    const kinds = [() => this.change(), () => this.changeFile(), () => this.opening()]
    this.act(dice.of(kinds)())
  }
  play(): void {
    const { dice, h } = this
    const living = this.tasks.filter((task) => this.lives(task))
    const often = (times: number, work: () => void): void => {
      for (let count = 0; count < times; count++) {
        h.world.seat.proc = dice.of(living)
        work()
      }
    }
    often(PATHS, () => this.compare(this.look()))
    often(LISTS, () => this.listSome())
    often(OPENS, () => this.useSome())
    often(CHANGES, () => this.changeSome())
    wrong.push(...broken(h.world))
  }
}

stopClock()
await chooseCore(process.env.LAB_CORE, coreFile)
await checkStores(process.env.LAB_CORE)
const begun = performance.now()
for (let seed = 1; seed <= SEEDS; seed++) {
  clock.now += seed
  const before = wrong.length
  new Names(new Dice(seed)).play()
  if (wrong.length > before) wrong.push(`(seed ${seed})`)
}
await saveReached()
const bad = wrong.concat(Array.from(strayStores))
const kinds = Array.from(seen, ([kind, count]) => `${kind}: ${count}`)
  .toSorted()
  .join("\n")
const took = Math.round(performance.now() - begun)
console.log(
  bad.length === 0
    ? `ok: ${SEEDS * PATHS} paths and ${SEEDS * CHANGES} changes, ${repaired} better than in TypeScript, ${took} ms.\n${kinds}`
    : `WRONG\n${bad.slice(0, 40).join("\n")}\n${kinds}`,
)
process.exit(bad.length === 0 ? 0 : 1)
