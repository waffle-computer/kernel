/**
 * Check paths, links, listings, open files and changes under /proc against the recorded two-core runs.
 * For further seeds repeat the program on fresh tables with the other Rust build.
 * `LAB_CORE=rust-checked bun packages/waffle/tests/kernel/core/proc-names.ts [SEEDS]`.
 */
import { Core, coreNamed } from "./builds.ts"
import { History, type Proposal, RECORDED } from "./proc-history.ts"
import { changes } from "./order-answers.ts"
import { positiveCount } from "./counts.ts"
import { parkPlacement } from "../../../kernel/abi/placement.ts"
import { FdFlag, Open, SetTime } from "../../../kernel/abi/wire.ts"
import type { Calls } from "../../../kernel/abi/calls.ts"
import { RustCore } from "../../../kernel/core/core.ts"
import { makePlace, type Place } from "../../../kernel/worker/program.ts"
import { FOLLOW, STAT_BYTES } from "../../../kernel/abi/file-calls.ts"
import { P, ProcState } from "../../../kernel/tables/layout.ts"
import type { Task } from "../../../kernel/worker/task/task.ts"
import { clearOpenedNames, copyOf, restore, tablesOf } from "../compared-tables.ts"
import { AT_CWD, broken, clock, stopClock, type World } from "../world.ts"
import { CheckedCore } from "./checked.ts"
import { coreFile } from "./files.ts"
import { Dice } from "./dice.ts"
import { asText, begins, NOBODY, Scene } from "./proc-scene.ts"
import { checkStores, saveReached, strayStores } from "./store-check.ts"
import { chooseCore } from "./version.ts"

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
/** What a process may run, and the file to which that leads. What each ran before leads nowhere, and so does `/proc/self/exe` then. */
const PROGRAMS = [
  ["/bin/tool", "/bin/tool"],
  ["/l1", "/etc/passwd"],
  ["/nowhere", "/nowhere"],
  ["/loop1", "/loop1"],
  ["/homel/file", "/home/u/file"],
  ["/proc/self/exe", "/proc/self/exe"],
  ["/", "/"],
] as const
/** What it may have open, or work in. */
const OPENED = ["/etc", "/open/a", "/homel", "/proc", "/proc/self", "/proc/uptime", "/dev/null"]
const LISTED = ["/proc", "/proc/self", "/proc/self/fd", "/proc/self/task", "/proc/sys/kernel"]
const PLACES = ["/", "/etc", "/homel/pub", "/proc/self", "/proc/self/fd", "/proc"]

const wrong: string[] = []
const seen = new Map<string, number>()

/** Use the imports and memory of a program on the selected core. */
class Program {
  private readonly place: Place
  constructor(world: World) {
    const { core } = world.kernel
    if (!(core instanceof RustCore))
      throw new Error("choose a Rust build to check the /proc histories")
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
    for (const [i, path] of paths.entries()) {
      for (let at = 0; at < path.length; at++) bytes[PATHS_AT[i]! + at] = path.charCodeAt(at)
    }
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
/** A call and the paths that gave it its descriptors. */
interface Attempt {
  readonly name: Name
  /** The path by which its file was opened. */
  readonly opened?: string
  readonly paths?: readonly string[]
  readonly args: readonly Arg[]
}
const show = ({ name, paths = [], opened = "", args }: Attempt): string =>
  `${name}(${paths.concat(opened).join(" ")}; ${args.join()})`
/** Where a path is, and how long it is. */
const at = (path: string, index = 0): [number, number] => [PATHS_AT[index]!, path.length]

class Names extends Scene {
  private readonly program = new Program(this.h.world)
  constructor(
    dice: Dice,
    private readonly history: History,
  ) {
    super(dice)
    for (const task of this.tasks) this.furnish(task)
  }
  /** Gives a process a program, a directory to work in and open files. */
  private furnish(task: Scene["tasks"][number]): void {
    const { dice, h } = this
    const { by, seat } = h.world
    const [path, leadsTo] = dice.of(PROGRAMS)
    if (!this.lives(task)) return
    begins(h.world, task.slot, { path, args: new Uint8Array(4), name: path }, leadsTo)
    seat.proc = task
    by.chdir(task, dice.of(PLACES))
    for (let count = dice.below(OPEN_FILES); count > 0; count--)
      if (dice.rarely(4)) by.pipe(task, 0)
      else h.open(dice.of(OPENED), { write: dice.rarely(5) })
  }
  private lives({ slot, pid }: Scene["tasks"][number]): boolean {
    const { kernel } = this.h.world
    return kernel.proc(slot, P.Pid) === pid && kernel.proc(slot, P.State) !== ProcState.Zombie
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

  private call(attempt: Attempt): string {
    const { core } = this.h.world.kernel
    const tally = core instanceof CheckedCore ? core.tally.calls[attempt.name] : undefined
    const missed = tally?.missed
    const got = this.program.call(this.h.task, attempt)
    if (tally && tally.missed !== missed) wrong.push(`unanswered: ${show(attempt)}`)
    const kind = `${attempt.name} ${Number.parseInt(got)}`
    seen.set(kind, (seen.get(kind) ?? 0) + 1)
    return got
  }
  private compare(attempt: Attempt): void {
    const answer = this.call(attempt)
    if (this.history.check(this.h.task.pid, show(attempt), answer))
      throw new Error(`read-only call with rollback: ${show(attempt)}`)
  }
  private act(attempt: Attempt): void {
    const { h, history } = this
    const live = tablesOf(h.world)
    const before = copyOf(live)
    const answer = this.call(attempt)
    const now = copyOf(live)
    const previous = copyOf(before)
    clearOpenedNames(previous)
    clearOpenedNames(now)
    if (history.check(h.task.pid, show(attempt), answer, changes(previous, now)))
      restore(live, before)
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
    for (let count = 0; count < 3; count++) this.act({ ...this.useOpen(fd), opened: path })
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
    this.history.end()
  }
}

export async function runNames(proposal?: Proposal): Promise<void> {
  const seeds = proposal ? RECORDED : positiveCount(process.argv[2] ?? RECORDED, "seed count")
  stopClock()
  const chosen = coreNamed(process.env.LAB_CORE)
  await chooseCore(chosen, coreFile)
  await checkStores(process.env.LAB_CORE)
  const begun = performance.now()
  for (let seed = 1; seed <= seeds; seed++) {
    clock.now += seed
    const before = wrong.length
    const history = new History(seed, undefined, proposal)
    new Names(new Dice(seed), history).play()
    if (seed > RECORDED) {
      await chooseCore(chosen === Core.RUST ? Core.CHECKED : Core.RUST, coreFile)
      new Names(new Dice(seed), new History(seed, history.lines)).play()
      await chooseCore(chosen, coreFile)
    }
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
      ? `ok: ${seeds * PATHS} paths and ${seeds * CHANGES} changes, ${took} ms.\n${kinds}`
      : `WRONG\n${bad.slice(0, 40).join("\n")}\n${kinds}`,
  )
  if (bad.length) throw new Error("proc name checks failed")
}
if (import.meta.main) await runNames()
