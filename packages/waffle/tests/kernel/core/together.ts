/**
 * The same random programs on two systems at once, one with the TypeScript core and one with the Rust core. After each step
 * the answers, the programs' memories, who waits, whose wake word moved and all tables must be the same. Each system has two
 * Workers with programs, and a call that has to wait really suspends its program.
 */
import { BLOCK, type Calls, GONE } from "../../../kernel/abi/calls.ts"
import { wrapped } from "../../../kernel/abi/gate.ts"
import { causeOf, Jspi, jspiPlacement, Restart } from "../../../kernel/abi/placement.ts"
import { LEAVE } from "../../../kernel/abi/trap.ts"
import { Sub } from "../../../kernel/abi/poll-wire.ts"
import {
  Clock,
  FdFlag,
  Open,
  Signal,
  SignalMode,
  WaitId,
  WaitOption,
} from "../../../kernel/abi/wire.ts"
import { Ready } from "../../../kernel/core-ts/combined/kernel/kernel.ts"
import {
  BLOCK_BASE,
  FD_FILE,
  I as Pipe,
  MOST_BLOCKS,
  MOST_PIPES,
  PIPE_BASE,
} from "../../../kernel/core-ts/combined/kernel/layout.ts"
import { Flag, TIMER_BYTES, TimerFlag } from "../../../kernel/core-ts/terminals/event-calls.ts"
import { Ctl, EpollBit } from "../../../kernel/core-ts/terminals/kernel/epoll.ts"
import { Kind } from "../../../kernel/core-ts/terminals/kernel/kinds.ts"
import { AREA } from "../../../kernel/core/area.ts"
import type { RustCore } from "../../../kernel/core/core.ts"
import { Making } from "../../../kernel/core/making.ts"
import { makePlace, type Place } from "../../../kernel/worker/program.ts"
import { correctBlocks } from "../blocks.ts"
import type { PartResult } from "../../../../../lab/combined/core/parts.ts"
import {
  DIRECT_PAGES,
  Durable,
  Errno,
  F,
  FILE_BASE,
  FileKind,
  FOLLOW,
  formatFiles,
  Futex,
  G,
  Head,
  Job,
  type KernelLayout,
  kernelLayout,
  type Lifecycle,
  MaskChange,
  NONE,
  P,
  PAGE as FILE_PAGE,
  PAGE_WORDS,
  PIPE_BUF,
  PROC_BASE,
  ProcState,
  QUEUE_BASE,
  signaled,
  Task,
  THREAD_OVER,
  W,
  WORKER_BASE,
} from "../core.ts"
import {
  clearBehindEnds,
  clearFreeHandles,
  clearOpenedNames,
  clearPipeDefaults,
  clearSocketDefaults,
  clearTerminalModes,
  clearOldLinks,
  copyOf,
  differences,
  joinWaiting,
  nextDifference,
  type Tables,
  tablesOf,
  unusedPages,
} from "../compared-tables.ts"
import {
  answering,
  AT_CWD,
  broken,
  clock,
  FURNITURE,
  idle,
  inOneMoment,
  LONGER,
  newTask,
  newProgramMemory,
  newWorkerWith,
  tablesFor,
  USERS,
  type World,
} from "../world.ts"
import { auditAdded, dropOldNotes, makeFifo } from "./added.ts"
import { CheckedCore } from "./checked.ts"
import { eventsOf } from "./eventful.ts"
import { type Asked, inTime, putQuestions } from "./polling.ts"
import { watchStep } from "./watch-step.ts"
import {
  MAX_TIMERS,
  MAX_WATCHES,
  Network,
  NETWORK_BASE,
  Timer,
  TIMER_BASE,
  Watch,
  WATCH_BASE,
} from "../../../kernel/core-ts/terminals/kernel/rows.ts"
import { argumentsFor, Forgotten, forgetLingers, remind } from "./left-out.ts"
import { NEVER_WAIT, SOCKET_IMPORTS, socketStep } from "./socket-steps.ts"
import "./sockets.ts"
import { Dice } from "./dice.ts"
import { dropNotedEnds } from "../how-it-ends.ts"
import { auditEpolls } from "../audit/epolls.ts"
import { auditWatches } from "../audit/watches.ts"

const WORKERS = [1, 2] as const
const PROCESSES = 32
const CACHE_PAGES = 512
export const PAGE = 65536
/** More than a pipe holds. */
export const GUEST_PAGES = 4
/** At `OPENED` an `open` of a FIFO tells the descriptor. TypeScript does so before the other end is there, so nobody compares it. */
export const [IOVS, OUT, TIME, OPENED, PATH, QUESTIONS, ANSWERS, BUFFER] = [
  0, 256, 384, 488, 512, 1024, 2048, 4096,
] as const
/** What the calls of `epoll`, `timerfd` and the signals get, and what the last ones say. */
const [EVENT, SETTING, SET, TAKEN, INFO] = [400, 416, 448, 456, 464] as const
const WASI = "wasi_snapshot_preview1"
const PROC = "runtime_proc"
const FS = "runtime_fs"
/** What the programs here import, with the types of the arguments as in `gate.ts`. */
const IMPORTS = {
  read: [WASI, "fd_read", "iiii"],
  write: [WASI, "fd_write", "iiii"],
  close: [WASI, "fd_close", "i"],
  flags: [WASI, "fd_fdstat_set_flags", "ii"],
  open: [FS, "path_open_mode", "iiiiiIIiii"],
  pipe: [PROC, "pipe2", "ii"],
  dup: [PROC, "fd_dup", "iii"],
  wait: [PROC, "waitid", "iiii"],
  mask: [PROC, "signal_mask", "iii"],
  kill: [PROC, "kill", "ii"],
  killGroup: [PROC, "kill_group", "ii"],
  pid: [PROC, "getpid", ""],
  parent: [PROC, "parent_process_id", ""],
  group: [PROC, "getpgid", "i"],
  session: [PROC, "getsid", "i"],
  setpgid: [PROC, "setpgid", "ii"],
  setsid: [PROC, "setsid", ""],
  signal: [PROC, "signal", "ii"],
  thread: [PROC, "thread_id_of", "i"],
  threadKill: [PROC, "thread_kill", "ii"],
  waitAt: [PROC, "__waffle_wait32", "iiIi"],
  stat: [FS, "path_filestat_ext", "iiiiii"],
  chdir: [FS, "chdir", "ii"],
  fchdir: [FS, "fchdir", "i"],
  seek: [WASI, "fd_seek", "iIii"],
  sleep: [PROC, "clock_nanosleep", "iiii"],
  mkdir: [FS, "path_create_directory_mode", "iiii"],
  mkfifo: [FS, "path_mkfifo", "iiii"],
  rmdir: [WASI, "path_remove_directory", "iii"],
  unlink: [WASI, "path_unlink_file", "iii"],
  symlink: [WASI, "path_symlink", "iiiii"],
  link: [WASI, "path_link", "iiiiiii"],
  rename: [WASI, "path_rename", "iiiiii"],
  ioctl: [PROC, "tty_ioctl", "iii"],
  openMaster: [PROC, "tty_openpt", "ii"],
  openPeer: [PROC, "tty_open_peer", "iii"],
  fstat: [FS, "fd_filestat_ext", "iii"],
  chmod: [FS, "path_filestat_set_mode", "iiiii"],
  fchmod: [FS, "fd_filestat_set_mode", "ii"],
  utimensat: [WASI, "path_filestat_set_times", "iiiiIIi"],
  futimens: [WASI, "fd_filestat_set_times", "iIIi"],
  access: [FS, "path_access", "iiiii"],
  readdir: [WASI, "fd_readdir", "iiiIi"],
  readlink: [WASI, "path_readlink", "iiiiii"],
  ftruncate: [WASI, "fd_filestat_set_size", "iI"],
  truncate: [FS, "path_truncate", "iiiI"],
  pread: [WASI, "fd_pread", "iiiIi"],
  pwrite: [WASI, "fd_pwrite", "iiiIi"],
  flock: [FS, "fd_flock", "ii"],
  lock: [FS, "fd_lock", "iiiiIIi"],
  eventfd: [PROC, "eventfd", "ii"],
  timer: [PROC, "timerfd_create", "ii"],
  set: [PROC, "timerfd_settime", "iiii"],
  signalfd: [PROC, "signalfd", "iii"],
  take: [PROC, "sigtimedwait", "iiii"],
  epoll: [PROC, "epoll_create1", "i"],
  watch: [PROC, "epoll_ctl", "iiii"],
  news: [PROC, "epoll_pwait", "iiiIii"],
  inotify: [FS, "inotify_init1", "i"],
  observe: [FS, "inotify_add_watch", "iiii"],
  forget: [FS, "inotify_rm_watch", "ii"],
  follow: [PROC, "pidfd_open", "ii"],
  poll: [WASI, "poll_oneoff", "iiii"],
  ...SOCKET_IMPORTS,
} as const
/** With this import a program can have threads, and its calls hold the files that they use. Those of every second seed have it. */
const THREADS = { module: "wasi", name: "thread-spawn" }
export type Name = keyof typeof IMPORTS
const NAMES = Object.keys(IMPORTS) as Name[]
/** After these the TypeScript core comes back at once. In Rust no call does so while something waits for the program: a handler, a stop or its end. */
const COMES_BACK_AT_ONCE: ReadonlySet<Name> = new Set<Name>(
  (
    [
      "close",
      "flags",
      "open",
      "pipe",
      "dup",
      "eventfd",
      "timer",
      "set",
      "signalfd",
      "epoll",
      "watch",
      "pid",
      "parent",
      "group",
      "session",
      "setpgid",
      "setsid",
      "thread",
      "inotify",
      "observe",
      "forget",
      "follow",
      "openMaster",
      "openPeer",
    ] as readonly Name[]
  ).concat(NEVER_WAIT),
)
const SENDS: ReadonlySet<Name> = new Set(["write", "send", "sendto", "sendmsg"])
/**
 * These wake others and then wait, in one change. A thread that a signal took out of an earlier wait is still on that list, so it
 * can wake itself. Its new wait is over at once then, and it looks once more.
 */
const WAKE_THEMSELVES: ReadonlySet<Name> = new Set<Name>(["flock", "open"])
const COMPARE_EVERY = 16
const MOST_KINDS = 40
/** So many turns of the job queue are more than any call here needs to get on. */
const MOST_TURNS = 400

/**
 * Chromium has room for about a hundred memories at once, and on a busy computer it frees them too late. So those of programs that
 * have ended are used again.
 */
const memories: WebAssembly.Memory[] = []
const sharedMemories: WebAssembly.Memory[] = []
const memoriesFor = ({ hasThreads }: Habits): WebAssembly.Memory[] =>
  hasThreads ? sharedMemories : memories
/** For the program that every Worker of a test has. Nothing here runs it. */
const unused = newProgramMemory()
function cleanMemory(habits: Habits): WebAssembly.Memory {
  const memory = memoriesFor(habits).pop()
  if (!memory)
    return new WebAssembly.Memory({
      initial: GUEST_PAGES,
      maximum: GUEST_PAGES,
      shared: habits.hasThreads,
    })
  new Uint8Array(memory.buffer).fill(0)
  return memory
}

/** A process or thread, with a memory of its own. */
interface Runner {
  readonly task: Task
  readonly place: Place
  readonly worker: World
  readonly calls: Readonly<Record<Name, (...args: number[]) => Promise<number>>>
  /** Does what waits for the program. */
  readonly settle: () => Promise<number>
  /** A call that is not over. */
  busy: boolean
  /** And has waited. */
  hasWaited: boolean
  /** Which that was, or the last one. */
  doing?: Name
  args: readonly number[]
  /** What `needlessIn` found when it began. */
  needless: readonly number[]
  /** How its last call ended. */
  said: string
  /** Only that its next call fails is compared, and not with which errno. */
  anyErrno: boolean
  /** A call of its threw, and that ends a program. */
  hasFailed: boolean
  /** Handlers that ran. */
  readonly handled: number[]
}

/** What is told of a call in which a program has left, because it had to stop. */
const LEFT = "left"
/**
 * While the `open` of a FIFO waits, its descriptor is there in TypeScript already. In Rust, as on Linux, only the call has the open
 * file until then. This makes `words` say so too, for a program without threads.
 */
function takeHalfOpen(words: Int32Array, { task, place, busy, doing, said }: Runner): void {
  const fd = place.seat.progress - 1
  if (!(busy || said === LEFT) || doing !== "open" || fd < 0) return
  const row = PROC_BASE + task.slot * P.WORDS
  words[row + P.Uses] = words[row + P.Fds + fd]! & FD_FILE
  words[row + P.Fds + fd] = 0
}

/** Which argument says where a call puts what is known of a file, and where the three times are in that. */
const TIMES_AT: Partial<Record<Name, number>> = { stat: 4, fstat: 1 }
const TIMES = [40, 48, 56] as const
const NS_PER_MS = 1_000_000n
/** And where the length and the blocks are. */
const [LENGTH, BLOCKS] = [32, 80] as const
/**
 * Where names are on disk on one side only. A call that waits for them takes the time again, and that one is later, so only the
 * milliseconds agree. And while the map of a file is on disk, it counts as if it had no holes.
 */
function levelStat({ place, args }: Runner, name: Name): void {
  const argument = TIMES_AT[name]
  if (argument === undefined) return
  const memory = new DataView(place.memory!.buffer, args[argument])
  for (const at of TIMES) {
    const time = memory.getBigInt64(at, true)
    memory.setBigInt64(at, time - (time % NS_PER_MS), true)
  }
  if (memory.getBigInt64(LENGTH, true) > DIRECT_PAGES * FILE_PAGE)
    memory.setBigInt64(BLOCKS, 0n, true)
}

const REFUSE_EMPTY_READ = new Set<number>([Kind.EVENT, Kind.TIMER, Kind.EPOLL, Kind.PROCESS])
/** TypeScript reports zero bytes on these descriptors. Linux leaves the count alone and returns EINVAL. */
function countBeforeEmptyRead(
  { task, place, worker: { kernel } }: Runner,
  args: readonly number[],
): number | undefined {
  if (args[1] !== IOVS || args[2] !== 1 || args[3] !== OUT) return
  const view = new DataView(place.memory!.buffer)
  if (view.getUint32(IOVS + 4, true) !== 0) return
  const file = kernel.file(task.slot, args[0]!)
  if (file === NONE || !REFUSE_EMPTY_READ.has(kernel.fileWord(file, F.Kind))) return
  return view.getUint32(OUT, true)
}

const SLASH = 0x2f
/** The paths of each call: which argument says where the path is, and which one where it starts. `chdir` has none for that. */
const PATHS_OF: Readonly<
  Partial<Record<Name, readonly (readonly [path: number, from?: number])[]>>
> = {
  open: [[2, 0]],
  stat: [[2, 0]],
  chdir: [[0]],
  mkdir: [[1, 0]],
  mkfifo: [[1, 0]],
  rmdir: [[1, 0]],
  unlink: [[1, 0]],
  symlink: [[3, 2]],
  link: [
    [2, 0],
    [5, 4],
  ],
  rename: [
    [1, 0],
    [4, 3],
  ],
  chmod: [[1, 0]],
  utimensat: [[2, 0]],
  access: [[1, 0]],
  readlink: [[1, 0]],
  truncate: [[1, 0]],
}
/**
 * The open directories that a call is given and doesn't need, because its path starts at the root, and no other path of it starts
 * there. As in the tables, one more than their rows.
 */
function needlessIn(
  { task, place, worker: { kernel } }: Runner,
  name: Name,
  args: readonly number[],
): number[] {
  const bytes = new Uint8Array(place.memory!.buffer)
  const startOf = (from: number | undefined): number =>
    from === undefined || args[from] === AT_CWD
      ? kernel.proc(task.home, P.Cwd)
      : kernel.file(task.slot, args[from]!) + 1
  const starts = PATHS_OF[name] ?? []
  const [needed, needless] = [false, true].map((isWhole) =>
    starts
      .filter(([path]) => (bytes[args[path]!] === SLASH) === isWhole)
      .map(([, from]) => startOf(from)),
  ) as [number[], number[]]
  return needless.filter((file) => !needed.includes(file))
}
/**
 * A call that waits may keep those too: Rust always does, and TypeScript only for an `open`. Both keep what the call needs, but Rust
 * keeps it twice when both paths start there.
 */
function dropNeedless(words: Int32Array, { task, needless }: Runner): void {
  const row = PROC_BASE + task.slot * P.WORDS
  // Only Rust records which list this call joined. Compare the actual wake and answer on both.
  words[row + P.WaitList] = 0
  const kept: number[] = []
  for (const word of [words[row + P.Uses]!, words[row + P.UsesToo]!]) {
    if (word === 0) continue
    const refs = FILE_BASE + (word - 1) * F.WORDS + F.Refs
    // When nobody else has it any more, only one of the two may have closed it, and that shows.
    const isDropped = (needless.includes(word) || kept.includes(word)) && words[refs]! >= 2
    if (isDropped) words[refs]!--
    else kept.push(word)
  }
  words[row + P.Uses] = kept[0] ?? 0
  words[row + P.UsesToo] = kept[1] ?? 0
}

/**
 * When a process ends that has the last use of several deleted files, TypeScript frees each while it still has the lock, and Rust
 * all of them after that, the last one first. Which numbers the next files get follows from the order. So here TypeScript waits
 * until then too.
 */
function freesAfterwards({ files }: World): void {
  const settle = files.settle.bind(files)
  files.settle = () => {
    const { mayReap } = files
    files.mayReap = false
    settle()
    files.mayReap ||= mayReap
  }
}
/** Something beside the programs of a system that works on the same tables, such as a disk. */
export interface Neighbour {
  /** Does what programs wait for. */
  readonly serve: () => void
  /** Leaves out of a copy of the tables what means nothing and may differ. */
  readonly clear: (tables: Tables) => void
  /** Programs that wait for it, though it does not know. */
  readonly forgotten: () => readonly number[]
}
/** One system. */
export class Side {
  readonly workers: readonly World[]
  readonly runners = new Map<number, Runner>()
  /** A child can be collected after its runner is gone, even by a different parent. */
  private readonly users = new Map<number, number>()
  /** Programs that wait, and what lets them go on. */
  readonly waiting = new Map<number, () => void>()
  readonly woken = new Set<number>()
  readonly wrong: string[] = []
  /** Somebody's send has waited and is over since the last look. */
  hasSentLate = false
  /** Of the core in TypeScript, when its programs talk. */
  readonly forgotten?: Forgotten
  readonly tables: Tables
  /** The memories that its programs have now. */
  private readonly lent = new Set<WebAssembly.Memory>()
  private readonly neighbour: Neighbour | undefined
  constructor(
    readonly name: string,
    readonly habits: Habits,
    move?: Subject["move"],
  ) {
    const at = kernelLayout({ pages: CACHE_PAGES, processes: PROCESSES })
    const memory = tablesFor(at)
    if (!move) formatFiles(memory, at, habits.isDurable ? Durable.DISK : Durable.NO)
    this.neighbour = move?.(this, memory, at)
    this.workers = WORKERS.map((worker) => this.addWorker(memory, at, worker))
    const [first] = this.workers as [World, World]
    first.make(FURNITURE)
    first.tasks.push(...USERS.map((user) => newTask(first, user)))
    first.root.put(LONGER.path, LONGER.bytes, LONGER.mode)
    makeFifo(first)
    const { volume } = habits
    if (volume) {
      const { at: path, pages = 0, mode = 0o755 } = volume
      first.make([{ kind: Making.MOUNT, path, mode, pages }])
    }
    inOneMoment(first)
    this.tables = tablesOf(first)
    const { kernel } = first
    const slots = first.tasks.map(({ slot }) => slot)
    // The first one gets another number by that.
    kernel.beFirst(0)
    for (const slot of slots) this.add(new Task(slot, kernel.proc(slot, P.Pid)), first)
    if (habits.talks && !kernel.core) this.forgotten = new Forgotten(kernel)
  }
  private addWorker(memory: SharedArrayBuffer, at: World["at"], worker: number): World {
    const lifecycle: Lifecycle = { ...idle, tick: (p) => this.tick(world, p) }
    const world = newWorkerWith(unused, memory, at, worker, [], undefined, lifecycle)
    eventsOf(world)
    freesAfterwards(world)
    world.kernel.onWake = (slot) => void this.woken.add(slot)
    // Threads and forks that this Worker may take.
    for (const kind of [Job.Thread, Job.Resume]) world.kernel.addModule(0, kind)
    world.kernel.begin()
    world.kernel.setIdle(false)
    return world
  }
  private tick({ calls, kernel }: World, p: Task): number {
    if (calls.gone(p)) return GONE
    return kernel.isStopped(p.slot) ? kernel.blockUntil(p.slot) && BLOCK : 0
  }
  private lend(): WebAssembly.Memory {
    const memory = cleanMemory(this.habits)
    this.lent.add(memory)
    return memory
  }
  private takeBack(memory: WebAssembly.Memory): void {
    this.lent.delete(memory)
    memoriesFor(this.habits).push(memory)
  }
  /** Nobody runs or wakes these programs any more, so not even a call that waits still uses its memory. */
  close(): void {
    for (const memory of this.lent) this.takeBack(memory)
  }
  add(task: Task, worker: World): Runner {
    const { calls, kernel } = worker
    const placement = jspiPlacement(calls as Calls<Task>, (p) => this.sleep(worker, p))
    const wanted = NAMES.map((name) => ({
      module: IMPORTS[name][0] as string,
      name: IMPORTS[name][1] as string,
    })).concat(this.habits.hasThreads ? THREADS : [])
    const place = makePlace(
      { wanted },
      calls,
      placement,
      kernel.core as RustCore | undefined,
      this.lend(),
    )
    place.guest.bind(place.memory!)
    place.seat.proc = task
    place.beside?.enter(task.slot)
    const runner: Runner = {
      task,
      place,
      worker,
      busy: false,
      hasWaited: false,
      args: [],
      needless: [],
      said: "",
      anyErrno: false,
      hasFailed: false,
      handled: [],
      settle: Jspi.promising(
        placement.blocking(place.seat, {
          arity: 0,
          restart: Restart.NOINTR,
          interrupted: () => 0,
          call: () => (calls.gone(task) ? GONE : 0),
        }),
      ),
      calls: Object.fromEntries(
        NAMES.map((name) => [
          name,
          Jspi.promising(
            wrapped(
              IMPORTS[name][2],
              place.imports[IMPORTS[name][0]]![IMPORTS[name][1]] as WebAssembly.ImportValue,
              place.seat.broken,
            ),
          ),
        ]),
      ) as Runner["calls"],
    }
    // Its handlers only say that they ran. Those of signals with an odd number let the call go on.
    place.seat.dispatch = () => {
      const signal = kernel.claimSignal(task.slot)
      if (signal === 0) return 0
      runner.handled.push(signal)
      return signal % 2 === 1 ? 1 | 2 : 1
    }
    if (!kernel.core) this.users.set(task.pid, kernel.proc(task.home, P.Uid))
    this.runners.set(task.slot, runner)
    return runner
  }
  private sleep({ kernel }: World, { slot }: Task): Promise<void> {
    const hasMoved = kernel.proc(slot, P.Wake) !== kernel.parkedAt
    this.woken.delete(slot)
    const runner = this.runners.get(slot)!
    runner.hasWaited = true
    const { doing } = runner
    if (hasMoved && doing && WAKE_THEMSELVES.has(doing)) this.woken.add(slot)
    else if (hasMoved) this.wrong.push(`${slot} waits for a word that has moved`)
    this.standStill(slot)
    return new Promise((resolve) => void this.waiting.set(slot, resolve))
  }
  begin(slot: number): void {
    this.runners.get(slot)!.worker.kernel.setRunning(slot, true)
  }
  /** Its thread runs no more. Its parent may be waiting to hear that all of the program has stopped. */
  standStill(slot: number): void {
    const { kernel } = this.runners.get(slot)!.worker
    kernel.setRunning(slot, false)
    kernel.stoodStill(kernel.homeOf(slot))
  }
  /** Those that were told to stop and haven't looked yet. */
  stopping(): number[] {
    const all = Array.from(this.runners.values())
    return all
      .filter(({ busy, task: { slot }, worker: { kernel } }) => {
        const isTold = !busy && kernel.isStopped(slot)
        return isTold && kernel.proc(slot, P.Active) !== 0
      })
      .map(({ task }) => task.slot)
      .toSorted((a, b) => a - b)
  }
  /** TypeScript always writes zero for si_uid. Compare Rust with the user recorded when the child started. */
  private correctWait(memory: WebAssembly.Memory, out: number): void {
    const info = new DataView(memory.buffer, out)
    const pid = info.getInt32(0, true)
    if (pid === 0) return
    const uid = this.users.get(pid)
    if (uid === undefined) return void this.wrong.push(`wait reported unknown child ${pid}`)
    info.setInt32(12, uid, true)
  }
  /** Make a call, up to where it waits. */
  async call(slot: number, name: Name, args: readonly number[]): Promise<void> {
    const runner = this.runners.get(slot)!
    const { kernel } = runner.worker
    const { anyErrno } = runner
    runner.anyErrno = false
    const own = this.habits.talks
      ? argumentsFor(kernel, slot, runner.place.memory!, name, args)
      : args
    if (!own) return void (runner.said = "left out")
    runner.busy = true
    runner.hasWaited = false
    runner.doing = name
    runner.args = args
    runner.needless = needlessIn(runner, name, args)
    runner.said = ""
    const given = Array.from(IMPORTS[name][2], (type, i) =>
      type === "I" ? BigInt(own[i]!) : own[i]!,
    )
    const over = (said: string): void => {
      runner.busy = false
      this.hasSentLate ||= runner.hasWaited && SENDS.has(name)
      runner.said = anyErrno && Number(said) > 0 ? "an errno" : said
      if (this.habits.namesAreAway && said === "0") levelStat(runner, name)
    }
    const isOver = kernel.core !== undefined || !COMES_BACK_AT_ONCE.has(name)
    const count = !kernel.core && name === "read" ? countBeforeEmptyRead(runner, own) : undefined
    const call = runner.calls[name](...(given as number[]))
    const whole = isOver ? call : call.then((result) => runner.settle().then(() => result))
    whole.then(
      (result) => {
        const { files } = runner.worker
        const { memory } = runner.place
        if (count !== undefined && result === 0) {
          new DataView(memory!.buffer).setUint32(OUT, count, true)
          return over(String(Errno.INVAL))
        }
        if (!kernel.core) correctBlocks(files, memory!, IMPORTS[name][1], own, result)
        if (!kernel.core && name === "wait" && result === 0) this.correctWait(memory!, own[3]!)
        over(String(result))
      },
      (error) => {
        over(error === LEAVE ? LEFT : (causeOf(runner.place.seat, error) as Error).name)
        runner.hasFailed = error !== LEAVE && slot !== 0
      },
    )
    await this.settle(runner)
  }
  private async settle(runner: Runner): Promise<void> {
    for (let turn = 0; runner.busy && !this.waiting.has(runner.task.slot); turn++) {
      if (turn > MOST_TURNS)
        return void this.wrong.push(`${runner.task.slot} neither waits nor ends`)
      await Promise.resolve()
    }
  }
  /** Everybody who was woken goes on, one after the other, until nobody can. */
  async goOn(): Promise<void> {
    for (let turn = 0; turn < MOST_TURNS; turn++) {
      this.forgotten?.wake()
      this.neighbour?.serve()
      for (const { kernel } of this.workers) kernel.takeWoken((slot) => void this.woken.add(slot))
      const slot = Array.from(this.waiting.keys())
        .filter((slot) => this.woken.has(slot))
        .toSorted((a, b) => a - b)[0]
      if (slot === undefined && !this.bury()) return this.lookForForgotten()
      if (slot === undefined) continue
      const resume = this.waiting.get(slot)!
      this.waiting.delete(slot)
      this.woken.delete(slot)
      this.begin(slot)
      resume()
      await this.settle(this.runners.get(slot)!)
    }
    this.wrong.push("somebody is always woken")
  }
  private lookForForgotten(): void {
    for (const slot of this.neighbour?.forgotten() ?? []) this.wrong.push(`${slot} waits for ever`)
  }
  /** End one process whose program has left or failed. */
  private bury(): boolean {
    for (const {
      task,
      busy,
      hasFailed,
      worker: { calls, kernel },
    } of this.runners.values()) {
      if (busy) continue
      if (hasFailed) {
        this.end(task.slot, signaled(Signal.SEGV))
        return true
      }
      if (!calls.gone(task)) continue
      const why = kernel.proc(task.slot, P.Kill)
      this.end(task.slot, task.over ?? signaled(why > 0 ? why : 0))
      return true
    }
    return false
  }
  end(slot: number, status: number): void {
    const runner = this.runners.get(slot)!
    const {
      worker: { kernel },
      place,
      busy,
    } = runner
    // The first file that closes is also the last one that somebody gets again.
    takeHalfOpen(this.tables.kernel, runner)
    this.runners.delete(slot)
    this.woken.delete(slot)
    kernel.end(slot, status)
    if (!busy) this.takeBack(place.memory!)
  }
  fork(slot: number, moves: boolean): number {
    const { worker } = this.runners.get(slot)!
    const { kernel } = worker
    const child = kernel.fork(slot)
    if (child < 0) return child
    let home = worker
    if (moves) {
      home = this.workers.find((other) => other !== worker)!
      kernel.giveJob(child, WORKERS[this.workers.indexOf(home)]!, {
        kind: Job.Resume,
        module: 0,
        block: 0,
        value: 0,
        bytes: 0,
        arena: 0,
        from: NONE,
      })
      this.take(home)
    } else this.add(new Task(child, kernel.proc(child, P.Pid)), home)
    return child
  }
  /** `worker` runs what was given to it or waits in the queue. */
  take(worker: World): number {
    const { kernel } = worker
    const slot = kernel.nextJob()
    if (slot === NONE) return slot
    kernel.takeJob(slot)
    kernel.finishJob(slot)
    const home = kernel.homeOf(slot)
    this.add(new Task(slot, kernel.proc(home, P.Pid), home, kernel.proc(slot, P.Thread)), worker)
    this.countThreads(kernel)
    return slot
  }
  /** Every other process ends. The first one gets a signal when it is alone. */
  killSome(odd: number): void {
    const { kernel } = this.workers[0]!
    if (this.runners.size === 1) return void kernel.kill(kernel.proc(0, P.Pid), Signal.INT)
    for (let slot = 1; slot < kernel.procHigh; slot++) {
      if (
        slot % 2 !== odd ||
        kernel.proc(slot, P.State) !== ProcState.Running ||
        kernel.homeOf(slot) !== slot
      )
        continue
      kernel.kill(kernel.proc(slot, P.Pid), Signal.KILL)
    }
  }
  /** The descriptors of a process that are open files of this kind. */
  filesOf(slot: number, kind: number): number[] {
    const { kernel } = this.workers[0]!
    const home = kernel.homeOf(slot)
    return Array.from({ length: kernel.proc(home, P.FdHigh) }, (_, fd) => fd).filter((fd) => {
      const file = kernel.file(slot, fd)
      return file !== NONE && kernel.fileWord(file, F.Kind) === kind
    })
  }
  isOf(slot: number, fd: number, kind: number): boolean {
    const { kernel } = this.workers[0]!
    const file = kernel.file(slot, fd)
    return file !== NONE && kernel.fileWord(file, F.Kind) === kind
  }
  /** So many bytes has the longest write that waits for room where this descriptor leads. The first piece has most of a long one. */
  waitingToWrite(slot: number, fd: number): number {
    const { kernel } = this.workers[0]!
    const targetOf = (slot: number, fd: number): number => {
      const file = kernel.file(slot, fd)
      return file === NONE ? NONE : kernel.fileWord(file, F.Target)
    }
    const target = targetOf(slot, fd)
    const lengths = Array.from(this.runners.values())
      .filter(({ busy, doing }) => busy && doing === "write")
      .filter(({ task, args }) => targetOf(task.slot, args[0]!) === target)
      .map(({ place }) => new DataView(place.memory!.buffer).getUint32(IOVS + 4, true))
    return Math.max(0, ...lengths)
  }
  startThread(slot: number): number {
    const { kernel } = this.runners.get(slot)!.worker
    const number = kernel.spawnThread(slot, 0, 0)
    this.countThreads(kernel)
    return number
  }
  /** A program wakes threads with an instruction, which is no call. */
  wakeAt(slot: number, address: number, count: number): number {
    const { beside, wake } = this.runners.get(slot)!.place
    return (beside?.wake ?? wake)(address, count, 0)
  }
  /** What a call must know is also on the tasks. */
  private countThreads(kernel: World["kernel"]): void {
    for (const { task } of this.runners.values()) task.threaded = kernel.hasThreads(task.slot)
  }
  /** Of each process: its state, its home, how many threads it has, and its descriptors. */
  rows(): string[] {
    const { kernel } = this.workers[0]!
    const told = [
      P.State,
      P.Home,
      P.Worker,
      P.Parent,
      P.Threads,
      P.FirstLeft,
      P.Exit,
      P.Kill,
      P.Stopped,
      P.Uses,
      P.UsesToo,
      P.Cwd,
      P.FdHigh,
    ]
    return Array.from(
      { length: kernel.procHigh },
      (_, slot) =>
        `${slot}: ${told.map((field) => `${P[field]} ${kernel.proc(slot, field)}`).join(" ")} fds ${Array.from({ length: kernel.proc(slot, P.FdHigh) }, (_, fd) => kernel.file(slot, fd)).join()}`,
    )
  }
  /** Of all processes, and at the end that of whoever draws the terminals. */
  wakeWords(): number[] {
    const { kernel } = this.workers[0]!
    const words = Array.from({ length: PROCESSES }, (_, slot) => kernel.proc(slot, P.Wake))
    return words.concat(kernel.words[G.ScreenWake]!)
  }
  private changes = 0
  /** As far as both must agree. How often somebody was woken is not part of that, and neither are the bells of the Workers. */
  comparable(): Tables {
    const tables = copyOf(this.tables)
    const { kernel: words } = tables
    // Nor how many turns there were at the words that threads wait for. Rust takes none when the word has changed already. Who has
    // waited longest shows in who is woken.
    for (let slot = 0; slot < PROCESSES; slot++) {
      const row = PROC_BASE + slot * P.WORDS
      for (const field of [P.Wake, P.TtyUntil, P.TtyUntil + 1, P.TtyCall, P.Turns, P.FutexTurn])
        words[row + field] = 0
      if (words[row + P.Futex] !== Futex.Waiting) words[row + P.FutexAt] = 0
    }
    for (const worker of WORKERS) words[WORKER_BASE + worker * W.WORDS + W.Wake] = 0
    for (const runner of this.runners.values()) {
      takeHalfOpen(words, runner)
      if (this.waiting.has(runner.task.slot)) dropNeedless(words, runner)
    }
    // It also drops the note of an open file that waits for a process, whose number is below 0. TypeScript has no such notes.
    dropOldNotes(words, PROCESSES)
    dropNotedEnds(words, PROCESSES)
    // The time of day.
    words.fill(0, QUEUE_BASE, QUEUE_BASE + PROCESSES)
    for (const word of [G.OverWake, G.ScreenWake, G.Demand]) words[word] = 0
    if (this.habits.talks) {
      forgetBlocks(words)
      forgetLingers(words)
      // When several listeners end at once, Rust tells the page once.
      words[NETWORK_BASE + Network.Listeners] = 0
    }
    joinWaiting(tables)
    forgetPlaces(words)
    countTimers(words)
    for (const page of unusedPages(tables)) tables.store.fill(0, page, page + PAGE_WORDS)
    clearBehindEnds(tables)
    clearFreeHandles(tables)
    clearOpenedNames(tables)
    clearPipeDefaults(tables)
    clearSocketDefaults(words)
    clearTerminalModes(words)
    clearOldLinks(tables)
    // TypeScript frees a file in a change of its own, after the one that takes its last name. So only whether something changed is the same.
    const changes = tables.store[Head.CHANGES]!
    tables.store[Head.CHANGES] = Number(changes !== this.changes)
    this.changes = changes
    this.neighbour?.clear(tables)
    return tables
  }
}

/** Where the bytes of a pipe lie. Rust begins a ring anew for a long write when nothing is in it. How many there are stays. */
function forgetPlaces(words: Int32Array): void {
  for (let pipe = 0; pipe < MOST_PIPES; pipe++) {
    const row = PIPE_BASE + pipe * Pipe.WORDS
    words[row + Pipe.Head]! -= words[row + Pipe.Tail]!
    words[row + Pipe.Tail] = 0
  }
}
/** In Rust a timer that is due says only that, until somebody reads it. In TypeScript whoever looks counts it. Here each is due once. */
function countTimers(words: Int32Array): void {
  const TOLD = 1 << 30
  for (let timer = 0; timer < MAX_TIMERS; timer++) {
    const row = TIMER_BASE + timer * Timer.WORDS
    if (words[row + Timer.Ticks] !== TOLD) continue
    words[row + Timer.Ticks] = 1
    words.fill(0, row + Timer.Due, row + Timer.Due + 2)
  }
}
/** Rust collects a large datagram in a pipe of its own, so others get other blocks meanwhile. Whether each has one stays. */
function forgetBlocks(words: Int32Array): void {
  for (let pipe = 0; pipe < MOST_PIPES; pipe++) {
    const word = PIPE_BASE + pipe * Pipe.WORDS + Pipe.Block
    words[word] = Math.min(words[word]!, 0)
  }
  words.fill(0, BLOCK_BASE, BLOCK_BASE + MOST_BLOCKS)
}

// ---- What the programs do ----

/** What a kernel answers at once. A program gets its own answer later. */
type Answer = number | void
type Act = (side: Side) => Answer | Promise<Answer>
export interface Step {
  readonly text: string
  readonly run: Act
}
/** A step that a kernel makes for the process, and not its program. */
export type Through = (text: string, act: (world: World, task: Task) => Answer) => Step
/** No process ever has this number. */
const NOBODY = 31_999
/** SIGTSTP. */
const STOP_FROM_KEYS = 20
const SIGNALS = [
  1,
  2,
  Signal.KILL,
  10,
  Signal.TERM,
  Signal.CHLD,
  Signal.CONT,
  Signal.STOP,
  STOP_FROM_KEYS,
  3,
] as const
const NO_SIGNAL = 0
/** Those that end a process which doesn't handle them. SIGKILL does it also while the process is stopped. */
const ENDS: ReadonlySet<number> = new Set([1, 2, 3, 10, Signal.TERM])
const STOPS: ReadonlySet<number> = new Set([Signal.STOP, STOP_FROM_KEYS])
const LENGTHS = [
  0, 1, 5, 8, 63, 64, 65, 100, 1000, 4095, 4096, 4097, 5000, 16_384, 70_000, 200_000,
] as const
/** So much goes into a file in one change with both cores. Rust makes one change of a longer write too, see `long-writes.ts`. */
export const FILE_WRITE = AREA.STAGE_BYTES
const WATCH_BITS = [0, 0, EpollBit.ET, EpollBit.ONESHOT] as const
/** Seconds. No program here ever gets so far, so only a signal ends such a sleep. */
const [NO_TIME, LONG_TIME] = [0, 1_000_000] as const
const FOR_EVER = -1
/** Where threads wait for each other. The last one is not where a word can be. */
const WORDS = [2048, 2048, 2052, 2050] as const
const PATHS = [
  "/open/a",
  "/open/b",
  "/etc/passwd",
  "/dev/null",
  "/open/new-one",
  "/open",
  "/none",
] as const

function putPieces(
  memory: WebAssembly.Memory,
  pieces: readonly (readonly [number, number])[],
  fill: number | undefined,
): void {
  const view = new DataView(memory.buffer)
  const bytes = new Uint8Array(memory.buffer)
  pieces.forEach(([at, length], i) => {
    view.setUint32(IOVS + i * 8, at, true)
    view.setUint32(IOVS + i * 8 + 4, length, true)
    if (fill === undefined) return
    for (let j = 0; j < length && at + j < bytes.length; j++) bytes[at + j] = fill + j + (j >>> 8)
  })
}
/**
 * What the programs of a seed do. The two cores differ on purpose in a few places, and there Rust does what Linux does. No seed
 * may come to one, and the seeds together have the rest. `borders.ts` has cases for what is left out here.
 */
export interface Habits {
  /** With threads the TypeScript core makes a call of each piece of a list, and Rust one of the whole list. */
  readonly hasThreads: boolean
  /** A write of which a part is out ends with that part when a handler has run. In TypeScript it goes on after some signals. */
  readonly hasHandlers: boolean
  /** They also have events, timers, signals and epolls, and watch files. */
  readonly watches: boolean
  /** Most of what they do is with sockets. */
  readonly talks: boolean
  /** What changes is noted for a disk Worker, though there is none. */
  readonly isDurable: boolean
  /** Open files wait for bytes and processes don't. When both do, Rust finds circles that TypeScript doesn't. */
  readonly filesWait?: boolean
  /**
   * In Rust names leave memory, and stay away until a program asks. Then the tables differ, and so does who waits for the disk. The
   * answers have to be the same.
   */
  readonly namesAreAway?: boolean
  /** Another volume, how many pages it may have, and who may make files there. Without a word only the first user. */
  readonly volume?: { readonly at: string; readonly pages?: number; readonly mode?: number }
}
/** Chooses what the process `slot` does next. */
export type Choose = (dice: Dice, side: Side, slot: number, index: number) => Step
/** What the random programs are about. */
export interface Subject {
  readonly habitsOf: (seed: number) => Habits
  readonly choose: Choose
  /**
   * Asked before each step, of the side in TypeScript. The answer says after the step whether it has come to a place where the two
   * differ on purpose. They have nothing in common then, and the seed is over.
   */
  readonly watch?: (side: Side) => () => boolean
  /** Some calls change a row in TypeScript before they fail, and leave words in it that nobody looks at. */
  readonly failsLate?: boolean
  /** Moves in beside the programs of a system, and makes the volume for their files. */
  readonly move?: (side: Side, memory: SharedArrayBuffer, at: KernelLayout) => Neighbour
  /** What the neighbour does now and then, while no program calls. The programs in `free` could call in the middle of it. */
  readonly between?: (
    dice: Dice,
    side: Side,
    free: readonly number[],
    index: number,
  ) => Step | undefined
}
export const habitsOf = (seed: number): Habits => ({
  hasThreads: seed % 2 === 1,
  hasHandlers: seed % 4 < 2,
  watches: seed % 3 === 0,
  talks: seed % 5 < 2,
  isDurable: false,
})
type Pieces = readonly (readonly [at: number, length: number])[]
/** Only the first piece can be outside. With another one Rust moves nothing, and TypeScript what is before it. */
function piecesFrom(dice: Dice, lengths: readonly number[]): Pieces {
  let at = BUFFER + dice.below(9)
  return lengths.map((wanted, index) => {
    const length = Math.min(wanted, GUEST_PAGES * PAGE - at)
    const isOutside = dice.rarely(80) && index === 0
    const piece = [isOutside ? GUEST_PAGES * PAGE - 3 : at, length] as const
    at = Math.min(at + length + dice.below(5), GUEST_PAGES * PAGE)
    return piece
  })
}
/**
 * A list that is longer than `PIPE_BUF` is written in pieces by the TypeScript core, and one of them may find no room where a
 * part of the list has. Each piece for a file is a change of its own there, and has its own time. Each piece that somebody types is
 * one too, and a signal key takes back only the echo of its own piece. The end of a longer write waits there until there is room for
 * all of it. That shows when a second writer waits, for whom less is enough.
 */
function piecesToWrite(
  dice: Dice,
  { hasThreads, hasHandlers }: Habits,
  { isFile, types }: { readonly isFile: boolean; readonly types: boolean },
  isAlone: boolean,
): Pieces {
  if (isFile) return piecesFrom(dice, [Math.min(dice.of(LENGTHS), FILE_WRITE)])
  const count = hasThreads || types ? 1 : dice.of([1, 1, 1, 2, 3, 0])
  const most = hasHandlers || !isAlone ? PIPE_BUF : Infinity
  if (count === 1) return piecesFrom(dice, [Math.min(dice.of(LENGTHS), most)])
  let left: number = PIPE_BUF
  return piecesFrom(
    dice,
    Array.from({ length: count }, () => {
      const length = Math.min(dice.of(LENGTHS), left)
      left -= length
      return length
    }),
  )
}
/** After a piece that it could fill, the TypeScript core looks for more, and stays on the list of those who wait. */
const piecesToRead = (dice: Dice): Pieces => piecesFrom(dice, [dice.of(LENGTHS)])
/** Up to four descriptors, and sometimes a clock that is due at once or never. */
function questionsFrom(dice: Dice): readonly Asked[] {
  const asked: Asked[] = Array.from({ length: 1 + dice.below(4) }, () => ({
    tag: dice.of([Sub.FD_READ, Sub.FD_READ, Sub.FD_WRITE, Sub.FD_STATE]),
    about: anyFd(dice),
  }))
  const seconds = dice.of([undefined, NO_TIME, LONG_TIME])
  if (seconds !== undefined)
    asked.splice(dice.below(asked.length + 1), 0, inTime(Clock.MONOTONIC, seconds * 1000))
  return asked
}
/** The set of a program, which has signal 1 at bit 0. */
const someSignals = (dice: Dice): bigint =>
  (1n << BigInt(dice.of(SIGNALS) - 1)) | (1n << BigInt(dice.of(SIGNALS) - 1))
/** On the clock of the timers: long over, and so far away that nobody gets there. */
const MOMENTS = [0n, 1n, 1n, BigInt(LONG_TIME)] as const
/** Makes a call after `put` has written what it gets. */
export type Given = (
  name: Name,
  text: string,
  args: readonly number[],
  put?: (view: DataView) => void,
) => Step
/** Who calls, and what the call may be about. */
interface About {
  readonly side: Side
  readonly slot: number
  readonly fd: number
  readonly pid: number
}
/**
 * An `epoll` begins, changes or ends a watch. One around another `epoll` always wants to hear of all that can be read: whoever wants
 * only changes hears more of them in Rust. And there a signal is told when it is sent, not when somebody looks.
 */
function watchingStep(dice: Dice, { side, slot, fd }: About, epoll: number, given: Given): Step {
  const how = dice.of([Ctl.ADD, Ctl.ADD, Ctl.MOD, Ctl.DEL])
  const events = dice.of([Ready.In, Ready.Out, Ready.In | Ready.Out]) | dice.of(WATCH_BITS)
  const isInner = side.isOf(slot, fd, Kind.EPOLL)
  const wanted = isInner ? Ready.In | (events & EpollBit.ONESHOT) : events
  const isKept = how === Ctl.MOD && new Repairs(side).hasNews(slot, epoll, fd)
  const does = isKept || side.isOf(slot, fd, Kind.SIGNAL) ? Ctl.DEL : how
  return given("watch", `${epoll} ${does} ${fd} ${wanted}`, [epoll, does, fd, EVENT], (view) => {
    view.setInt32(EVENT, wanted, true)
    view.setBigUint64(EVENT + 8, BigInt(fd), true)
  })
}
/** `eventfd`, `timerfd`, `signalfd`, `pidfd_open`, `epoll` and `inotify`. */
function eventStep(dice: Dice, about: About, given: Given): Step {
  const { fd, pid } = about
  const MOST_EVENTS = 8
  const flags = dice.of([0, 0, Flag.CLOEXEC, Flag.NONBLOCK])
  const epoll = dice.below(9)
  switch (dice.below(16)) {
    case 0:
      return given("eventfd", `${flags}`, [dice.below(3), flags | dice.of([0, Flag.SEMAPHORE])])
    case 1:
      return given("timer", `${flags}`, [Clock.MONOTONIC, flags])
    case 2: {
      // In Rust a new time isn't news for an `epoll`.
      if (new Repairs(about.side).isWatched(about.slot, fd))
        return given("timer", "", [Clock.MONOTONIC, 0])
      const seconds = dice.of(MOMENTS)
      return given("set", `${fd} ${seconds}`, [fd, TimerFlag.ABSTIME, SETTING, 0], (view) => {
        for (let at = 0; at < TIMER_BYTES; at += 8) view.setBigInt64(SETTING + at, 0n, true)
        view.setBigInt64(SETTING + TIMER_BYTES / 2, seconds, true)
      })
    }
    case 3: {
      const [set, changed] = [someSignals(dice), dice.of([-1, -1, fd])]
      const put = (view: DataView): void => view.setBigUint64(SET, set, true)
      return given("signalfd", `${changed} ${set}`, [changed, SET, flags], put)
    }
    case 4: {
      const [set, isNow] = [someSignals(dice), !dice.rarely(3)]
      return given(
        "take",
        `${set}${isNow ? " now" : ""}`,
        [SET, TAKEN, INFO, isNow ? TIME : 0],
        (view) => {
          view.setBigUint64(SET, set, true)
          view.setBigInt64(TIME, 0n, true)
          view.setInt32(TIME + 8, 0, true)
        },
      )
    }
    case 5:
      return given("epoll", "", [flags & Flag.CLOEXEC])
    case 6:
    case 7:
    case 8:
      return watchingStep(dice, about, epoll, given)
    case 9:
    case 10:
    case 11:
      return watchStep(dice, given, PATH)
    case 12:
      return given("follow", `${pid} ${flags}`, [pid, flags & Flag.NONBLOCK])
    default: {
      const time = dice.rarely(2) ? 0 : -1
      return given("news", `${epoll} ${time}`, [
        epoll,
        ANSWERS,
        1 + dice.below(MOST_EVENTS),
        time,
        0,
        OUT,
      ])
    }
  }
}
const anyFd = (dice: Dice): number => (dice.rarely(20) ? dice.of([-1, 64, 1000]) : dice.below(9))
/** `slot` makes a call for sockets. */
function talkStep(dice: Dice, { habits }: Side, slot: number, index: number): Step {
  const most = habits.hasHandlers ? PIPE_BUF : Infinity
  const { name, args, prepare } = socketStep(dice, anyFd(dice), most, index)
  return {
    text: `${name}(${args.join()})`,
    run: (at) => {
      prepare?.(at.runners.get(slot)!.place.memory!)
      return at.call(slot, name, args)
    },
  }
}
type Call = (name: Name, ...args: number[]) => Step
/**
 * Rust follows Linux in some places where TypeScript did not, and `repaired.ts` has a case for each. The two have nothing in common
 * any more once a step has come to such a place. So this knows the places, and whoever chooses a step takes a harmless one there.
 */
export class Repairs {
  private readonly kernel: World["kernel"]
  constructor(private readonly side: Side) {
    this.kernel = side.workers[0]!.kernel
  }
  private home(slot: number, field: P): number {
    return this.kernel.proc(this.kernel.homeOf(slot), field)
  }
  /** Whether a signal for whom the field says would act on a process that is stopped, or wait there beside one of the thread's own. */
  isAtKill(field: P.Pid | P.Group, id: number, signal: number): boolean {
    return Array.from(this.side.runners.keys()).some(
      (slot) =>
        this.home(slot, field) === id &&
        (this.actsOnStopped(slot, signal) || this.isSecond(slot, signal)),
    )
  }
  /** In Rust a signal waits until the process goes on. In TypeScript it ends it, and a second stop is forgotten. */
  private actsOnStopped(slot: number, signal: number): boolean {
    const isKept = (this.home(slot, P.Caught) | this.home(slot, P.Ignored)) & (1 << signal)
    const acts = ENDS.has(signal) || STOPS.has(signal)
    return this.home(slot, P.Stopped) !== 0 && isKept === 0 && acts
  }
  /** Whether the only thread has this signal waiting. */
  isSecond(slot: number, signal: number): boolean {
    return this.isAlone(slot) && this.waits(slot, 1 << signal)
  }
  /** Whether a signal waits that does nothing from now on. */
  isAtDispose(slot: number, signal: number, how: number): boolean {
    const doesNothing =
      how === SignalMode.IGNORE || (how === SignalMode.DEFAULT && !ENDS.has(signal))
    const home = this.kernel.homeOf(slot)
    return (
      doesNothing &&
      Array.from(this.side.runners.keys()).some(
        (other) => this.kernel.homeOf(other) === home && this.waits(other, 1 << signal),
      )
    )
  }
  /** Whether a second thread could take what the first one has sent itself. */
  isAtThread(slot: number): boolean {
    return this.isAlone(slot) && this.waits(slot, -1)
  }
  /** Whether this watch of an `epoll` has something to tell. A change makes it a new one in TypeScript, and in Rust it keeps its place. */
  hasNews(slot: number, epoll: number, fd: number): boolean {
    const { kernel } = this
    const [own, file] = [kernel.file(slot, epoll), kernel.file(slot, fd)]
    if (own < 0 || file < 0) return false
    const wanted = [kernel.fileWord(own, F.Target) + 1, file, fd]
    return this.watches.some(
      (row) =>
        kernel.words[row + Watch.IsReady] !== 0 &&
        [Watch.Epoll, Watch.File, Watch.Fd].every(
          (field, i) => kernel.words[row + field] === wanted[i],
        ),
    )
  }
  /** Whether an `epoll` watches this file. */
  isWatched(slot: number, fd: number): boolean {
    const { kernel } = this
    const file = kernel.file(slot, fd)
    return this.watches.some(
      (row) => kernel.words[row + Watch.Epoll] !== 0 && kernel.words[row + Watch.File] === file,
    )
  }
  private get watches(): readonly number[] {
    return Array.from({ length: MAX_WATCHES }, (_, watch) => WATCH_BASE + watch * Watch.WORDS)
  }
  private isAlone(slot: number): boolean {
    return this.home(slot, P.Threads) === 0
  }
  private waits(slot: number, signals: number): boolean {
    return (this.kernel.waitingSignals(slot) & signals) !== 0
  }
}
/** Another process or a group gets a signal. */
function killStep(dice: Dice, side: Side, others: readonly Runner[], call: Call): Step {
  const signal = dice.of(SIGNALS)
  const { pid } = dice.of(others).task
  const [name, field] = dice.rarely(3)
    ? (["killGroup", P.Group] as const)
    : (["kill", P.Pid] as const)
  return call(name, pid, new Repairs(side).isAtKill(field, pid, signal) ? NO_SIGNAL : signal)
}
/** A program chooses what a signal does or which ones wait, or sends itself one. */
function signalStep(dice: Dice, side: Side, slot: number, call: Call, through: Through): Step {
  const signal = dice.of(SIGNALS)
  const repairs = new Repairs(side)
  const isSecond = repairs.isSecond(slot, signal)
  const change = dice.of([MaskChange.Block, MaskChange.Unblock])
  if (dice.rarely(3))
    return through(`mask ${change} ${signal}`, ({ kernel }, { slot }) =>
      kernel.changeMask(slot, change, 1 << signal),
    )
  if (dice.rarely(5))
    return call("threadKill", dice.below(5), dice.of([NO_SIGNAL, isSecond ? NO_SIGNAL : signal]))
  if (dice.rarely(5))
    return call(
      "signal",
      signal,
      dice.of([isSecond ? SignalMode.QUERY : SignalMode.RAISE, SignalMode.QUERY]),
    )
  const how = dice.of(
    [SignalMode.DEFAULT, SignalMode.IGNORE].concat(
      side.habits.hasHandlers ? [SignalMode.HANDLE, SignalMode.HANDLE] : [],
    ),
  )
  const [noWait, noStop] = [dice.rarely(6) ? 0x200 : 0, dice.rarely(6) ? 0x100 : 0]
  if (repairs.isAtDispose(slot, signal, how)) return call("signal", signal, SignalMode.QUERY)
  return call("signal", signal, how | noWait | noStop)
}
/** Who a program and the others are, and which groups and sessions they make. */
function groupStep(dice: Dice, side: Side, { slot }: Task, call: Call): Step {
  const pids = Array.from(side.runners.values(), ({ task }) => task.pid)
  const one = dice.of([0, NOBODY].concat(pids))
  if (dice.rarely(3)) return call(dice.of(["group", "session"]), one)
  if (dice.rarely(4)) return call(dice.of(["pid", "parent"]))
  if (dice.rarely(6)) return call("thread", dice.below(5))
  if (dice.rarely(4) && slot !== 0) return call("setsid")
  return call("setpgid", one, dice.of([0, 0, -1, dice.of(pids)]))
}
/** A thread waits for a word of its memory, or wakes others that do. All words there are 0, and the memories are apart. */
function futexStep(dice: Dice, slot: number, call: Call): Step {
  const address = dice.of(WORDS)
  if (dice.rarely(2)) {
    const [expected, timeout] = dice.of([
      [0, FOR_EVER],
      [0, FOR_EVER],
      [0, NO_TIME],
      [1, FOR_EVER],
    ] as const)
    return call("waitAt", address, expected, timeout, 0)
  }
  const count = dice.of([0, 1, 1, 2, 100])
  return { text: `wakeAt(${address}, ${count})`, run: (at) => at.wakeAt(slot, address, count) }
}
/** `slot` calls. */
export function stepOf(dice: Dice, side: Side, slot: number, index: number): Step {
  const runner = side.runners.get(slot)!
  const { task } = runner
  const others = Array.from(side.runners.values()).filter(
    ({ task: { slot: other } }) => other !== 0,
  )
  const pidOf = ({ task }: Runner): number => task.pid
  const fd = anyFd(dice)
  const call: Call = (name, ...args) => ({
    text: `${name}(${args.join()})`,
    run: (at) => at.call(slot, name, args),
  })
  const given: Given = (name, text, args, put = () => {}) => ({
    text: `${name}(${text})`,
    run: (at) => {
      put(new DataView(at.runners.get(slot)!.place.memory!.buffer))
      return at.call(slot, name, args)
    },
  })
  const through: Through = (text, act) => ({
    text,
    run: (at) => {
      const { worker, task } = at.runners.get(slot)!
      return act(worker, task)
    },
  })
  const isThread = side.workers[0]!.kernel.homeOf(slot) !== slot
  if (side.habits.hasThreads && dice.rarely(8)) return futexStep(dice, slot, call)
  switch (dice.below(side.habits.watches ? 40 : 30)) {
    case 0:
    case 1:
    case 2: {
      const moves = dice.rarely(3)
      return {
        text: `fork${moves ? " to the other Worker" : ""}`,
        run: (at) => at.fork(slot, moves),
      }
    }
    case 3:
    case 4: {
      if (slot === 0 || (side.runners.size < 6 && !isThread))
        return call("wait", WaitId.ALL, 0, WaitOption.EXITED | WaitOption.NOHANG, OUT)
      const status = isThread && !dice.rarely(4) ? THREAD_OVER : dice.below(4) << 8
      return { text: `exit(${status})`, run: (at) => at.end(slot, status) }
    }
    case 5:
    case 6:
    case 7: {
      const [which, id] = dice.of([
        [WaitId.ALL, 0],
        [WaitId.ALL, 0],
        [WaitId.PID, pidOf(dice.of(Array.from(side.runners.values())))],
        [WaitId.PGID, dice.rarely(2) ? 0 : task.pid],
      ] as const)
      // Always for ended children too. Without them the TypeScript core waits when all have ended, where Rust says so.
      const events = dice.of([
        WaitOption.EXITED,
        WaitOption.EXITED,
        WaitOption.EXITED | WaitOption.STOPPED | WaitOption.CONTINUED,
        WaitOption.EXITED | WaitOption.STOPPED,
        0,
      ])
      return call(
        "wait",
        which,
        id,
        events |
          (dice.rarely(2) ? WaitOption.NOHANG : 0) |
          (dice.rarely(6) ? WaitOption.NOWAIT : 0) |
          (dice.rarely(4) ? WaitOption.WUSAGE : 0),
        dice.rarely(60) ? GUEST_PAGES * PAGE - 8 : OUT,
      )
    }
    case 8:
    case 9:
      return call("pipe", dice.rarely(60) ? GUEST_PAGES * PAGE - 4 : OUT, dice.below(2))
    case 10:
    case 11:
    case 12:
    case 13:
    case 14:
    case 15: {
      const waiting = side.waitingToWrite(slot, fd)
      const writes = dice.rarely(2) && waiting <= PIPE_BUF
      const types = side.isOf(slot, fd, Kind.MASTER)
      const isFile = side.isOf(slot, fd, FileKind.Regular)
      const pieces = writes
        ? piecesToWrite(dice, side.habits, { isFile, types }, waiting === 0 && !types)
        : piecesToRead(dice)
      const out = dice.rarely(80) ? GUEST_PAGES * PAGE - 2 : OUT
      return {
        text: `${writes ? "write" : "read"}(${fd}, ${JSON.stringify(pieces)})`,
        run: (at) => {
          putPieces(at.runners.get(slot)!.place.memory!, pieces, writes ? index : undefined)
          return at.call(slot, writes ? "write" : "read", [fd, IOVS, pieces.length, out])
        },
      }
    }
    case 16:
    case 17:
      return call("close", fd)
    case 18:
      return call("dup", fd, dice.below(12), dice.below(4))
    case 19: {
      const path = dice.of(PATHS)
      return {
        text: `open(${path})`,
        run: (at) => {
          const bytes = new Uint8Array(at.runners.get(slot)!.place.memory!.buffer)
          for (let i = 0; i < path.length; i++) bytes[PATH + i] = path.charCodeAt(i)
          return at.call(slot, "open", [
            AT_CWD,
            FOLLOW,
            PATH,
            path.length,
            path.includes("new") ? Open.CREAT : 0,
            path === "/open" ? 0x2 : 0x42,
            0,
            0,
            0o666,
            OUT,
          ])
        },
      }
    }
    case 20:
    case 21: {
      if (others.length === 0) return call("close", fd)
      return killStep(dice, side, others, call)
    }
    case 22:
      return signalStep(dice, side, slot, call, through)
    case 23:
      return groupStep(dice, side, task, call)
    case 24: {
      if (dice.rarely(3))
        return { text: "take a thread", run: (at) => at.take(at.runners.get(slot)!.worker) }
      if (!dice.rarely(3) || slot === 0 || !side.habits.hasThreads)
        return call("flags", fd, dice.rarely(2) ? FdFlag.NONBLOCK : 0)
      if (new Repairs(side).isAtThread(slot)) return call("flags", fd, 0)
      return { text: "start a thread", run: (at) => at.startThread(slot) }
    }
    case 25:
      return through("unlink /open/new-one", ({ calls }, task) =>
        calls.unlink(task, AT_CWD, "/open/new-one"),
      )
    case 26: {
      const seconds = dice.of([NO_TIME, LONG_TIME])
      return {
        text: `sleep(${seconds})`,
        run: (at) => {
          const view = new DataView(at.runners.get(slot)!.place.memory!.buffer)
          view.setBigInt64(TIME, BigInt(seconds), true)
          view.setInt32(TIME + 8, 0, true)
          // The rest would be another one on each side.
          return at.call(slot, "sleep", [Clock.MONOTONIC, 0, TIME, 0])
        },
      }
    }
    case 27:
    case 28:
    case 29: {
      const asked = questionsFrom(dice)
      return {
        text: `poll(${asked.map(({ tag, about, ms }) => `${Sub[tag]} ${ms ?? about}`).join(", ")})`,
        run: (at) => {
          putQuestions(new DataView(at.runners.get(slot)!.place.memory!.buffer), QUESTIONS, asked)
          return at.call(slot, "poll", [QUESTIONS, ANSWERS, asked.length, OUT])
        },
      }
    }
    default:
      return eventStep(
        dice,
        { side, slot, fd, pid: pidOf(dice.of(Array.from(side.runners.values()))) },
        given,
      )
  }
}

const running = (slot: number, { text, run }: Step): Step => ({
  text,
  run: (at) => {
    at.begin(slot)
    return run(at)
  },
})
/** The next check of a program that was told to stop. */
const stopAt = (slot: number): Step => ({
  text: "stand still",
  run: (at) => at.standStill(slot),
})

/** The first place where the memories of a program differ, with what is there on both sides. */
function firstDifference(one: Place, two: Place): string | undefined {
  const [a, b] = [one, two].map(({ memory }) => new Int32Array(memory!.buffer)) as [
    Int32Array,
    Int32Array,
  ]
  const opened = OPENED / Int32Array.BYTES_PER_ELEMENT
  const first = nextDifference(a, b, 0, a.length)
  const at = first === opened ? nextDifference(a, b, opened + 1, a.length) : first
  if (at === a.length) return undefined
  const [left, right] = [a, b].map((words) => words[at]!.toString(16))
  return `at ${at * Int32Array.BYTES_PER_ELEMENT}: ${left} and ${right}`
}
/**
 * On a full disk both wait for a save. When that fails, Rust says why, and TypeScript looks at everything again first, so it may
 * tell what has changed meanwhile.
 */
function levelFull([one, two]: readonly [Side, Side]): void {
  for (const [slot, { said, hasWaited }] of two.runners) {
    const other = one.runners.get(slot)
    const isFull = hasWaited && other?.hasWaited === true && said === String(Errno.NOSPC)
    if (isFull && Number(other.said) > 0) other.said = said
  }
}
function compareSteps(
  sides: readonly [Side, Side],
  before: readonly (readonly number[])[],
  tables: boolean,
  failsLate: boolean,
): string[] {
  const [one, two] = sides
  const wrong = sides.flatMap(({ name, wrong }) => wrong.map((text) => `${name}: ${text}`))
  if (one.habits.isDurable) levelFull(sides)
  const [a, b] = sides.map((side) =>
    Array.from(
      side.runners,
      ([slot, { busy, said, handled }]) => `${slot} ${busy ? "waits" : said} ${handled.join()}`,
    )
      .toSorted()
      .join("\n"),
  ) as [string, string]
  if (a !== b) wrong.push(`the answers differ:\n${a}\nand\n${b}`)
  const [moved, movedToo] = sides.map((side, i) =>
    side
      .wakeWords()
      .map((word, slot) => (word === before[i]![slot] ? "" : `${slot}`))
      .filter(Boolean)
      .join(),
  ) as [string, string]
  const areAlike = one.habits.namesAreAway !== true
  if (areAlike && moved !== movedToo)
    wrong.push(`woken were ${moved || "none"} and ${movedToo || "none"}`)
  for (const [slot, { place, doing, args }] of one.runners) {
    const other = two.runners.get(slot)?.place
    const differs = other && firstDifference(place, other)
    if (differs) wrong.push(`the memory of ${slot} after ${doing}(${args.join()}), ${differs}`)
  }
  if (!tables) return wrong
  const isLoose = failsLate || one.habits.talks
  return wrong.concat(
    areAlike ? differences(one.comparable(), two.comparable(), isLoose) : [],
    sides.flatMap(({ name, workers: [first] }) =>
      broken(first!)
        .concat(auditEpolls(first!.kernel), auditWatches(first!.kernel))
        .concat(auditAdded(first!.kernel))
        .map((text) => `${name}: ${text}`),
    ),
  )
}

interface Result {
  readonly steps: number
  readonly kinds: Readonly<Record<string, number>>
  readonly bad: readonly string[]
  readonly inRust: string
}
function stateOf({ runners }: Side, slot: number): string {
  const runner = runners.get(slot)
  if (!runner) return "gone"
  return runner.busy ? "waits" : (runner.said ?? "gone")
}
function outcomeOf(side: Side, slot: number, answer: Answer): string {
  const state = stateOf(side, slot)
  return state === "waits" ? state : String(answer ?? state)
}
async function run(
  { habitsOf, choose: stepOf, watch, failsLate = false, move, between }: Subject,
  seed: number,
  steps: number,
  every: number,
  from: number,
  choose: () => Promise<void>,
  tells: boolean,
): Promise<Result> {
  const dice = new Dice(seed)
  const usual = { ...answering }
  const habits = habitsOf(seed)
  const typescript = new Side("TypeScript", habits, move)
  await choose()
  const rust = new Side("Rust", habits, move)
  Object.assign(answering, usual)
  const sides = [typescript, rust] as const
  const said: string[] = []
  /** The last step of each process. */
  const last = new Map<number, string>()
  const waits = ({ name, waiting }: Side): string[] =>
    Array.from(
      waiting.keys(),
      (slot) => `${name}: ${slot} waits, its last step was ${last.get(slot)}`,
    )
  const kinds: Record<string, number> = {}
  const result = (step: number, bad: readonly string[]): Result => {
    for (const side of sides) side.close()
    return {
      steps: step,
      kinds,
      bad:
        bad.length === 0
          ? []
          : [`seed ${seed}, step ${step}`].concat(said.slice(-8), sides.flatMap(waits), bad),
      inRust: rust.workers
        .map(({ kernel }) => (kernel.core instanceof CheckedCore ? kernel.core.tally.report() : ""))
        .join("\n"),
    }
  }
  for (let i = 0; i < steps; i++) {
    clock.now += 1 + dice.below(5000)
    const [free, freeToo] = sides.map((side) =>
      Array.from(side.runners.values())
        .filter(({ busy, task, worker: { kernel } }) => !busy && !kernel.isStopped(task.slot))
        .map(({ task }) => task.slot)
        .toSorted((a, b) => a - b),
    ) as [number[], number[]]
    if (free.join() !== freeToo.join())
      return result(i, [`free are ${free.join()} and ${freeToo.join()}`])
    const before = sides.map((side) => side.wakeWords())
    const stopping = typescript.stopping()
    const isApart = watch?.(typescript)
    if (free.length === 0 && stopping.length === 0) {
      // Everybody waits or is stopped. Something from outside happens.
      for (const side of sides) side.killSome(i % 2)
      said.push(`${i}: everybody waits, so some are killed`)
    } else {
      const stops = stopping.length > 0 && (free.length === 0 || dice.rarely(4))
      const slot = dice.of(stops ? stopping : free)
      const makes = habits.talks && !dice.rarely(3) ? talkStep : stepOf
      const step =
        between?.(dice, typescript, free, i) ??
        (stops ? stopAt(slot) : running(slot, makes(dice, typescript, slot, i)))
      const answers: Answer[] = []
      for (const side of sides) answers.push(await step.run(side))
      const became = sides.map((side, j) => `${String(answers[j] ?? "")} ${stateOf(side, slot)}`)
      said.push(`${i}: ${slot} ${step.text} = ${became.join(" and ")}`)
      last.set(slot, said.at(-1)!)
      const kind = `${/^\w+/.exec(step.text)![0]} ${outcomeOf(typescript, slot, answers[0]!)}`
      kinds[kind] = (kinds[kind] ?? 0) + 1
      if (answers[0] !== answers[1]) return result(i, ["the results differ"])
    }
    for (const side of sides) await side.goOn()
    if (typescript.hasSentLate) remind(typescript.workers[0]!.kernel, rust.workers[0]!.kernel)
    typescript.hasSentLate = false
    typescript.forgotten?.look()
    if (isApart?.()) {
      kinds["seeds that ended early"] = 1
      break
    }
    const tables = i >= from && (i % every === 0 || i === steps - 1)
    const wrong = compareSteps(sides, before, tables, failsLate)
    if (wrong.length > 0)
      return result(
        i,
        tells ? wrong.concat(typescript.workers[0]!.kernel.describe(), typescript.rows()) : wrong,
      )
    // The first process has ended, and everything with it.
    if (typescript.runners.size === 0) break
  }
  return result(steps, [])
}

export const PROCESSES_AND_PIPES: Subject = { habitsOf, choose: stepOf }
/** So many seeds from `first` on. `choose` puts the Rust core in the place of the one in TypeScript. */
export async function together(
  first: number,
  count: number,
  steps: number,
  choose: () => Promise<void>,
  tells = false,
  subject = PROCESSES_AND_PIPES,
): Promise<PartResult> {
  const kinds: Record<string, number> = {}
  const bad: string[] = []
  let inRust = ""
  for (let seed = first; seed < first + count; seed++) {
    let tried = await run(subject, seed, steps, COMPARE_EVERY, 0, choose, tells)
    if (tried.bad.length > 0) {
      const from = tried.steps - COMPARE_EVERY
      const again = await run(subject, seed, tried.steps + 1, 1, from, choose, tells)
      if (again.bad.length > 0) tried = again
      bad.push(...tried.bad)
    }
    for (const [kind, times] of Object.entries(tried.kinds))
      kinds[kind] = (kinds[kind] ?? 0) + times
    ;({ inRust } = tried)
  }
  const most = Object.entries(kinds)
    .toSorted(([, a], [, b]) => b - a)
    .slice(0, MOST_KINDS)
    .map(([kind, times]) => `${kind}: ${times}`)
  return {
    text: `${count} random programs with ${steps} steps on both. Answers: ${most.join(", ")}${tells ? `\nthe last one:\n${inRust}` : ""}`,
    bad,
  }
}
