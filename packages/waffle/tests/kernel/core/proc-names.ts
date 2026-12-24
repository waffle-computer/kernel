/**
 * Where paths through `/proc` lead, what its links say and its directories have, and what `open` and the calls that change names do
 * there, in Rust and in TypeScript, on the same tables. The paths, the processes and who asks are random. In a process:
 * `LAB_CORE=rust-checked bun packages/waffle/tests/kernel/core/proc-names.ts [SEEDS]`.
 */
import { parkPlacement } from "../../../kernel/abi/placement.ts"
import { FdFlag, Open } from "../../../kernel/abi/wire.ts"
import type { Calls } from "../../../kernel/abi/calls.ts"
import type { RustCore } from "../../../kernel/core/core.ts"
import { makePlace, type Place } from "../../../kernel/worker/program.ts"
import { COMPUTED } from "../../../kernel/core-ts/files/src/shared/layout.ts"
import { ENTRIES, Entry } from "../../../kernel/core-ts/late/proc.ts"
import { Errno, FOLLOW, P, STAT_BYTES, type Task } from "../core.ts"
import {
  AT_CWD,
  broken,
  clock,
  copyOf,
  differences,
  restore,
  stopClock,
  tablesOf,
  type World,
} from "../world.ts"
import { CheckedCore } from "./checked.ts"
import { coreFile } from "./files.ts"
import { Dice } from "./dice.ts"
import { asText, NOBODY, Scene } from "./proc-scene.ts"
import { checkStores, saveReached, strayStores } from "./store-check.ts"
import { chooseCore } from "./version.ts"

const SEEDS = Number(process.argv[2] ?? 60)
const PATHS = 200
const LISTS = 10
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
const WASI = "wasi_snapshot_preview1"
const FS = "runtime_fs"
const MODULES = {
  path_filestat_ext: FS,
  path_open_mode: FS,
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
}
const errnoOf = (answer: string): number => Number.parseInt(answer)
/** Those that a listing doesn't count as Linux does, or that nobody could write. */
const MODES_AND_LINKS: ReadonlySet<number> = new Set([
  Entry.TASKS,
  Entry.SYS,
  Entry.SYS_KERNEL,
  Entry.PID_MAX,
])
/** The bytes that `stat` tells of one of those, without its links and its mode. */
function restOfStat(answer: string): string | undefined {
  const [, text = '""'] = /^\d+ ("(?:[^"\\]|\\.)*")/.exec(answer) ?? []
  const bytes = JSON.parse(text) as string
  const inode = Uint8Array.from(bytes.slice(8, 12), (byte) => byte.charCodeAt(0))
  if (inode.length < 4) return undefined
  const entry = (new DataView(inode.buffer).getUint32(0, true) - COMPUTED) % ENTRIES
  return MODES_AND_LINKS.has(entry)
    ? bytes.slice(0, 24) + bytes.slice(32, 68) + bytes.slice(72)
    : undefined
}
/** Where Rust is right and TypeScript wasn't. */
const REPAIRED: Readonly<Record<string, (attempt: Attempt, answers: Answers) => boolean>> = {
  "a name behind a pipe": ({ paths = [] }) =>
    paths.some((path) => /\/fd\/+\d+\/|\/std\w+\//.test(path)),
  // Linux has that rule as `protected_hardlinks`.
  "a second name for a file of somebody else": ({ name }, { got }) =>
    name === "path_link" && errnoOf(got) === Errno.PERM,
  "a thread under its own number": ({ paths = [] }, { want, threads }) =>
    errnoOf(want) === Errno.NOENT &&
    paths.some((path) => path.split("/").some((part) => threads.has(part))),
  "the arguments of a process that has ended": ({ paths = [] }, { want }) =>
    errnoOf(want) === Errno.NOENT && paths.some((path) => path.includes("/cmdline")),
  "how many names a directory has, and who may write a file": ({ name }, { got, want }) => {
    const rest = name === "path_filestat_ext" ? restOfStat(want) : undefined
    return rest !== undefined && rest === restOfStat(got)
  },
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
  constructor(world: World, core?: RustCore) {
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
  readonly paths?: readonly string[]
  readonly args: readonly Arg[]
}
const show = ({ name, paths = [], args }: Attempt): string =>
  `${name}(${paths.join(" ")}; ${args.join()})`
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
    const { calls, kernel, seat } = h.world
    kernel.commands.runs(task.slot, dice.of(PROGRAMS), new Uint8Array(4))
    if (!this.lives(task)) return
    seat.proc = task
    calls.chdir(task, dice.of(PLACES))
    for (let count = dice.below(OPEN_FILES); count > 0; count--)
      if (dice.rarely(4)) calls.pipe(task, 0)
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
    if (got === want) return true
    const { threads } = this
    if (Object.values(REPAIRED).some((is) => is(attempt, { got, want, threads }))) repaired++
    else wrong.push(`${show(attempt)} for ${this.h.task.pid}:\n  ${got}\n  instead of\n  ${want}`)
    return false
  }
  private get threads(): ReadonlySet<string> {
    const { kernel } = this.h.world
    const others = this.rows().filter((row) => kernel.proc(row, P.Home) !== row)
    return new Set(others.map((row) => String(kernel.proc(row, P.Pid))))
  }
  private compare(attempt: Attempt): void {
    const want = this.typescript.call(this.h.task, attempt)
    this.isRight(this.inRust(attempt, want), want, attempt)
  }
  /** Makes a call in both, each on the same tables, and compares what they have changed. */
  private act(attempt: Attempt): void {
    const { h } = this
    const live = tablesOf(h.world)
    const before = copyOf(live)
    const want = this.typescript.call(h.task, attempt)
    const after = copyOf(live)
    restore(live, before)
    const got = this.inRust(attempt, want)
    if (!this.isRight(got, want, attempt)) return void restore(live, before)
    const changes = differences(after, live, true)
    if (changes.length > 0)
      wrong.push(`${show(attempt)} for ${h.task.pid}: ${changes.slice(0, 5).join()}`)
  }
  private listSome(): void {
    const { dice, h } = this
    const { calls } = h.world
    const path = dice.rarely(3) ? this.path() : dice.of(LISTED)
    const fd = h.open(path, { flags: Open.DIRECTORY })
    if (fd < 0) return
    for (let count = 0; count < 4; count++) this.compare(this.list(fd))
    calls.close(h.task, fd)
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
    often(CHANGES, () => this.act(dice.rarely(3) ? this.change() : this.opening()))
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
