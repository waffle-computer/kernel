/** A small kernel without programs, on which the five calls can be tried. */
import { expectProgramClosed, openedProgram } from "./program-files.ts"
import { programsFor } from "../../kernel/worker/starting.ts"
import { HostSignals } from "./host-signals.ts"
import { ProgramStarts } from "./program-start.ts"
import { Wakes } from "./wakes.ts"
import { WorkerJobs } from "./worker-jobs.ts"
import { endProcess, ProcessCalls, programTask, setProcessWord } from "./processes.ts"
import { GONE as HAS_LEFT } from "../../kernel/abi/calls.ts"
import { SLOW } from "../../kernel/abi/gate.ts"
import { newSeat, type Seat } from "../../kernel/abi/placement.ts"
import { Guest } from "../../kernel/abi/wire.ts"
import type { SharedDisk } from "../../store/disk/disk.ts"
import { inTypeScript, type MakeHelpers } from "../../store/disk/helpers.ts"
import { check } from "./audit/store.ts"
import { beganIn, type KernelLayout, type Sizes, kernelLayout } from "../../kernel/tables/memory.ts"
import { bucketOf } from "../../kernel/tables/name-hash.ts"
import {
  freeSlot,
  leftInMemory,
  CombinedCalls,
  Files,
  Kernel,
  Locks,
  newMemory,
  fiveCalls,
  formatFiles,
} from "./core.ts"
import {
  DentryField as D,
  DentryFlag,
  Durable,
  END,
  FIRST_VOLUME,
  Head,
  InodeField as I,
  LOCK_NUMBER,
  MountField,
  PageField,
  PageState,
  ON_DISK,
} from "../../kernel/tables/store.ts"
import { mountRow } from "../../kernel/tables/mounts.ts"
import { ROOT_INO, SOURCE_WORDS, FileType, OpenFlag } from "../../kernel/tables/files.ts"
import type { BellOf } from "../../kernel/tables/process.ts"
import type { Lifecycle } from "../../kernel/worker/task/spawn.ts"
import { Device, FileSystem, type FiveCalls } from "../../kernel/abi/file-calls.ts"
import { DISK_OWNER, P } from "../../kernel/tables/layout.ts"
import { makeTask, type Task } from "../../kernel/worker/task/task.ts"
import { NO_THREAD, Unfinished } from "../../kernel/worker/task/unfinished.ts"
import { SystemImage } from "../../kernel/late/system-image.ts"
import { Making, type Order } from "../../kernel/core/making.ts"
import { Callers, Root, type Seen } from "./callers.ts"
import { makerInTypeScript, takeOverInTypeScript } from "./in-typescript.ts"
import { Core, coreNamed } from "./core/builds.ts"
import { WORKER } from "./workers.ts"
import { auditKernel } from "./audit/kernel.ts"
import { auditFiles } from "./audit/files.ts"

export { AT_CWD } from "./callers.ts"
export { GONE, OTHER, WORKER } from "./workers.ts"
export interface User {
  readonly uid: number
  readonly gid: number
}
/** Root, the owner of `/home/u`, one of the same group, and a stranger. */
export const USERS: readonly User[] = [
  { uid: 0, gid: 0 },
  { uid: 1000, gid: 100 },
  { uid: 1001, gid: 100 },
  { uid: 1002, gid: 200 },
]
export const LONG = "a-long-name-of-sixty-bytes-that-needs-more-than-one-slot-----"
export const TOOL = new Uint8Array(5000).fill(7)
const TOOL_ENTRY = {
  name: "tool",
  source: new Int32Array(SOURCE_WORDS).fill(1),
  paths: ["/bin/tool"],
  at: 0,
  size: TOOL.length,
}
const CHAIN = 45
const GUEST_PAGES = 1
const CACHE_PAGES = 256
/** So that comparing all tables takes less time. */
const FEW_PROCESSES = 64

/** What a Worker has for the programs that it runs. */
interface Parts {
  readonly seat: Seat<Task>
  readonly guest: Guest
  readonly calls: CombinedCalls
  readonly kernel: Kernel
  readonly files: Files
  readonly tasks: Task[]
  readonly five: FiveCalls
  /** It makes one call and ends. */
  readonly isForOneCall: boolean
  readonly stops: Stops
  /** Makes one thing of a list. Answers 0 or a negative errno. */
  readonly maker: Maker
}
/** What else happens while a call is on its way. */
interface Stops {
  meanwhile: (() => void) | undefined
}
/** One Worker of a system, and a program in it that calls. */
export class World implements Parts {
  readonly seat: Seat<Task>
  readonly guest: Guest
  /** Only for the host of a program. A test takes `by` or `root` to change something. */
  readonly calls: CombinedCalls
  readonly kernel: Kernel
  readonly files: Files
  readonly tasks: Task[]
  readonly five: FiveCalls
  readonly isForOneCall: boolean
  readonly stops: Stops
  readonly words: Int32Array
  readonly at: KernelLayout
  /** The words of the store, from its head on. */
  readonly store: Int32Array
  /** What any process does, by the name of the call. */
  readonly by = new Callers(this)
  readonly processes: ProcessCalls
  readonly signals: HostSignals
  readonly wakes: Wakes
  readonly jobs: WorkerJobs
  readonly programs: ProgramStarts
  /** What root does, and what was there before a test begins. */
  readonly root = new Root(this)
  readonly maker: Maker
  constructor({
    seat,
    guest,
    calls,
    kernel,
    files,
    tasks,
    five,
    isForOneCall,
    stops,
    maker,
  }: Parts) {
    this.seat = seat
    this.guest = guest
    this.calls = calls
    this.kernel = kernel
    this.processes = new ProcessCalls(kernel)
    this.signals = new HostSignals(kernel)
    const { disk } = answering
    this.wakes = new Wakes(kernel, () => diskWorker(kernel.memory, kernel.at, disk).side.answered)
    this.jobs = new WorkerJobs(kernel)
    this.programs = new ProgramStarts(kernel)
    this.files = files
    this.tasks = tasks
    this.five = five
    this.isForOneCall = isForOneCall
    this.stops = stops
    this.words = kernel.words
    this.at = kernel.at
    this.store = this.words.subarray(this.at.base)
    this.maker = maker
  }
  /** The same Worker with something else in place of what it has. */
  with(more: Partial<Parts>): World {
    return new World({ ...this, ...more })
  }
  /** The row of the file at this path, or of one that `stat` has told about. Programs only see its number. */
  rowOf(file: string | Pick<Seen, "dev" | "ino">): number {
    const { store, at } = this
    const { dev, ino } = typeof file === "string" ? this.root.look(file) : file
    for (let row = 1; row < store[Head.INODE_HIGH]!; row++) {
      const words = at.inode + row * I.WORDS
      // Files in memory have numbers of their own, which files on disk may have too.
      const isThere =
        store[words + I.MODE] !== 0 && FileSystem.FILES + store[words + I.VOLUME]! === dev
      if (isThere && (store[words + I.FILE]! & ~ON_DISK) === ino) return row
    }
    throw new Error(`file ${ino} has no row`)
  }
  /** The number of the Worker that has the lock, one more than its own, or 0. */
  get lockHolder(): number {
    return this.store[Head.LOCK]! & LOCK_NUMBER
  }
  /** Runs once, when the next call is about to take the lock. */
  set meanwhile(come: (() => void) | undefined) {
    this.stops.meanwhile = come
  }
  get meanwhile(): (() => void) | undefined {
    return this.stops.meanwhile
  }
  /** Answers 0 or a negative errno. */
  tryMaking(order: Order): number {
    return this.maker(order)
  }
  /** Makes what a list says, as the page does it when a system begins. */
  make(orders: readonly Order[]): void {
    for (const order of orders) {
      const errno = this.tryMaking(order)
      if (errno !== 0) throw new Error(`${order.path} was not made: ${errno}`)
    }
  }
}

/** Times are part of the tables, so the tests set the clock. The one that nobody can set is `ahead` of it when a system begins. */
export const clock = { now: 1_700_000_000_000, ahead: 0 }
/** Answers what starts it again. A test file has to do that at its end: the next one may run in the same process. */
export function stopClock(): () => void {
  const { now } = Date
  Date.now = () => clock.now
  return () => void (Date.now = now)
}

/** Memory for the tables of a system. All systems of a test begin at one moment, so that their tables can be compared. */
export function tablesFor(at: KernelLayout): SharedArrayBuffer {
  // In a browser the suite says which core it is.
  const named = globalThis.process?.env.LAB_CORE
  if (coreNamed(named) !== Core.TYPESCRIPT && !answering.isChosen)
    throw new Error(`This would try TypeScript and not ${named}: see \`chooseForFile\` in scene.ts`)
  const memory = answering.tables(at)
  beganIn(memory)[0] = clock.now + clock.ahead
  return memory
}

/** Who answers the five calls, and which memory it needs for the tables. The core in Rust puts itself here, see `core/version.ts`. */
export interface Answering {
  tables: (at: KernelLayout) => SharedArrayBuffer
  five: (calls: CombinedCalls, seat: Seat<Task>, guest: Guest, step?: () => void) => FiveCalls
  /** It can be stopped at every step, and `meanwhile` runs. Not so in a module as a page gets it. */
  isStepped: boolean
  /** It answers as Linux where the calls in TypeScript don't. */
  isRepaired: boolean
  /** Somebody has said which core this is. Otherwise it is the one in TypeScript, whatever was asked for. */
  isChosen: boolean
  /** Makes one thing of a list, see `kernel/core/making.ts`. Answers 0 or a negative errno. */
  maker: (world: Pick<World, "kernel" | "files">) => Maker
  /** Takes the lock from a lost Worker, when it had that, and takes its half change back. */
  takeOver: (world: World, gone: number) => void
  /** What a disk Worker with these tables does in them. */
  disk: (kernel: Kernel) => DiskSide
}
interface Evicting {
  evict(page: number): void
}
const NO_ROW = 0
/** More than any table has. A module takes no larger number, and the disk Worker adds some to it. */
export const MOST_ROWS = 2 ** 30
interface MakesRoom {
  makeRoom(rows: number, slots: number, keep: number): boolean
}
/** Nobody but a test names a single page. */
export const cacheOf = <Cache>(disk: SharedDisk): Cache =>
  (disk as unknown as { readonly cache: Cache }).cache
/** The disk stage belongs to its own Worker, even when the test plays every Worker on one thread. */
export function diskWorker(memory: SharedArrayBuffer, at: KernelLayout, select = answering.disk) {
  const kernel = new Kernel(memory, at, DISK_OWNER)
  return { kernel, side: select(kernel) }
}
export interface DiskSide {
  readonly make: MakeHelpers
  /** The disk has answered, and whoever waits for it looks again. */
  readonly answered: () => void
  /** This page leaves memory if it can. One that was used since the last time has another chance. */
  readonly letGo: (disk: SharedDisk, page: number) => void
  /** All names leave memory that can. */
  readonly namesGo: (disk: SharedDisk) => void
}
type Maker = (order: Order) => number
export const answering: Answering = {
  tables: newMemory,
  five: fiveCalls,
  maker: makerInTypeScript,
  takeOver: takeOverInTypeScript,
  isStepped: true,
  isRepaired: false,
  isChosen: false,
  disk: (kernel) => ({
    make: inTypeScript,
    answered: () => kernel.wakeDiskWaiters(),
    letGo: (disk, page) => disk.locked(() => cacheOf<Evicting>(disk).evict(page)),
    namesGo: (disk) =>
      void (disk.names as unknown as MakesRoom).makeRoom(MOST_ROWS, MOST_ROWS, NO_ROW),
  }),
}

export const idle: Lifecycle = {
  exec: () => 0,
  spawn: () => 0,
  leaveSpawn: () => {},
  forkReserve: () => 0,
  willFork: () => {},
  spawnThread: () => 0,
  cpuTime: () => 0,
  tick: () => 0,
  meteredCalls: 0,
}
function toolImage(): SystemImage {
  const bytes = new SharedArrayBuffer(TOOL.length)
  new Uint8Array(bytes).set(TOOL)
  return new SystemImage({ entries: [TOOL_ENTRY], bytes })
}

const image = toolImage()

/** Its store runs `step` around every change of a word, and `meanwhile` once before it takes the lock. */
export class SteppedFiles extends Files {
  step: () => void = () => {}
  readonly stops: Stops = { meanwhile: undefined }
  beforeLock(): void {
    const { meanwhile } = this.stops
    this.stops.meanwhile = undefined
    meanwhile?.()
  }
  override begin(): void {
    this.beforeLock()
    super.begin()
  }
  protected override set(address: number, value: number): void {
    this.step()
    super.set(address, value)
    this.step()
  }
  protected override mark(count: number): void {
    this.step()
    super.mark(count)
    this.step()
  }
  /** It moves the position in one go, without the list of what to undo. */
  override readNext(handle: number, into: Uint8Array, shared: boolean): number {
    this.step()
    const count = super.readNext(handle, into, shared)
    this.step()
    return count
  }
  protected override letReadersInto(version: number): void {
    this.step()
    super.letReadersInto(version)
    this.step()
  }
}
/** Those that make one call share this. To make a memory takes longer than the call. */
const forOneCall = newProgramMemory()
/**
 * What a Worker has: its own objects on the shared tables, and a program that calls. `step` runs around every change, and a
 * Worker that has one makes one call.
 */
export function newWorker(
  memory: SharedArrayBuffer,
  at: KernelLayout,
  worker: number,
  tasks: Task[],
  step?: () => void,
  lifecycle: Lifecycle = idle,
  bell?: BellOf,
): World {
  const own = step ? forOneCall : newProgramMemory()
  return newWorkerWith(own, memory, at, worker, tasks, step, lifecycle, bell)
}
/** The Worker is about to start the program at `path`, so it has that file open itself. */
export function opensProgram({ kernel, files, calls }: World, path: string, task?: Task): void {
  if (task) {
    openedProgram(calls, programsFor(calls).open(task, path, new Unfinished(task.slot)))
    return
  }
  if (kernel.core) {
    openedProgram(calls, kernel.core.openProgram(NO_THREAD, path, new Unfinished(NO_THREAD)))
    return
  }
  files.actFor(0, 0)
  const handle = files.open(ROOT_INO, path, OpenFlag.PATH, 0)
  if (!(handle > 0)) throw new Error(`no program: ${handle}`)
}
/**
 * The Worker is in the middle of a long write, for which it has taken so many pages. Those come first that the disk still waits for,
 * although no file has them any more.
 */
export function takesPages(
  { files, at }: Pick<World, "files" | "at">,
  worker: number,
  count: number,
): void {
  const { w } = files
  for (let taken = 0; taken < count; taken++) {
    const again = w[Head.PAGE_AGAIN]!
    const free = again === 0 ? w[Head.PAGE_FREE]! : 0
    const page = again || free || w[Head.PAGE_HIGH]!++
    const row = at.pageTable + page * PageField.WORDS
    if (again === 0) w[Head.PAGES_LEFT]!--
    else w[Head.PAGE_AGAIN] = w[row + PageField.AGAIN]!
    if (free !== 0) w[Head.PAGE_FREE] = w[row + PageField.NEXT]!
    w[row + PageField.STATE] = PageState.HELD | (again === 0 ? 0 : PageState.DIRTY)
    w[row + PageField.INODE] = 0
    w[row + PageField.AGAIN] = w[Head.HELD + worker]!
    w[Head.HELD + worker] = page
  }
}
export function newProgramMemory(): WebAssembly.Memory {
  return new WebAssembly.Memory({ initial: GUEST_PAGES })
}
/** A Worker whose program has the memory `own`, for a test that makes a new Worker again and again. */
export function newWorkerWith(
  own: WebAssembly.Memory,
  memory: SharedArrayBuffer,
  at: KernelLayout,
  worker: number,
  tasks: Task[],
  step?: () => void,
  lifecycle: Lifecycle = idle,
  bell?: BellOf,
): World {
  const kernel = new Kernel(memory, at, worker, bell)
  // Who closes a file asks it while anybody has a lock.
  kernel.locks = new Locks(kernel)
  const files = new SteppedFiles(memory, at, worker + 1)
  if (step) {
    files.step = step
    kernel.chaos = step
  }
  const calls = new CombinedCalls(kernel, files, image, lifecycle, step)
  const guest = new Guest()
  guest.bind(own)
  const seat = newSeat(tasks[0]!)
  return new World({
    seat,
    guest,
    calls,
    kernel,
    files,
    tasks,
    five: answering.five(calls, seat, guest, step),
    isForOneCall: step !== undefined,
    stops: files.stops,
    maker: answering.maker({ kernel, files }),
  })
}
/** `durable`: changes are noted for a disk Worker, though there is none. */
export function makeWorld(
  durable = false,
  pages = CACHE_PAGES,
  processes = FEW_PROCESSES,
  rows?: number,
): World {
  const format = (memory: SharedArrayBuffer, at: KernelLayout): void =>
    formatFiles(memory, at, durable ? Durable.DISK : Durable.NO)
  return worldOn(format, { pages, processes, rows })
}
/** `open` gets the tables ready for files. It may put a disk behind them. */
export function worldOn(
  open: (memory: SharedArrayBuffer, at: KernelLayout) => void,
  { pages = CACHE_PAGES, processes = FEW_PROCESSES, rows }: Sizes = {},
): World {
  const at = kernelLayout({ pages, processes, ...(rows !== undefined && { rows }) })
  const memory = tablesFor(at)
  open(memory, at)
  const tasks: Task[] = []
  const world = newWorker(memory, at, WORKER, tasks)
  world.make(FURNITURE)
  for (const user of USERS) tasks.push(newTask(world, user))
  world.root.put(LONGER.path, LONGER.bytes, LONGER.mode)
  world.seat.proc = tasks[0]!
  inOneMoment(world)
  return world
}

const NS_PER_MS = 1_000_000n
/**
 * Everything that was made since the clock stands has one time from now on. Each change is a little later than the one before, and how
 * many changes a list takes is up to the core that makes it. So this comes before the tables of two cores are compared.
 */
export function inOneMoment({ store, at }: World): void {
  const times = new BigInt64Array(store.buffer, store.byteOffset, store.length >> 1)
  const began = BigInt(clock.now) * NS_PER_MS
  const latest = times[Head.LATEST >> 1]!
  if (latest < began) return
  for (let row = 1; row < store[Head.INODE_HIGH]!; row++) {
    const inode = at.inode + row * I.WORDS
    const mode = store[inode + I.MODE]!
    if (mode === 0) continue
    // A directory has something else where a file has the time of its contents.
    const ofContents = mode >>> 16 === FileType.DIR ? [] : [I.CONTENTS]
    for (const field of [I.ATIME, I.MTIME, I.CTIME].concat(ofContents)) {
      const time = times[(inode + field) >> 1]!
      if (time >= began && time <= latest) times[(inode + field) >> 1] = began
    }
  }
  times[Head.LATEST >> 1] = began
}

/** A process of its own, with `/open` as its working directory. */
export function newTask({ kernel, by }: Pick<World, "kernel" | "by">, { uid, gid }: User): Task {
  const task = programTask(kernel)
  const { slot } = task
  // The steps before may have moved or removed the first one.
  if (by.chdir(task, "/open") !== 0 && by.chdir(task, "/") !== 0)
    throw new Error("no directory to work in")
  // Root has gone there, because the user may not be allowed to.
  setProcessWord(kernel, slot, P.Uid, uid)
  setProcessWord(kernel, slot, P.Gid, gid)
  return task
}

/** The call of the thread `slot` keeps the file of a program, as a start does for another Worker. Answers 0, or why it can't. */
export function keepProgram({ calls, kernel }: World, slot: number): number {
  const programs = programsFor(calls)
  const task = makeTask(slot, kernel.proc(slot, P.Pid), kernel.proc(slot, P.Home))
  const by = new Unfinished(slot)
  const opened = openedProgram(calls, programs.open(task, "/bin/tool", by))
  try {
    const answer = programs.keep(slot, opened.handle)
    if (answer === 0 && kernel.proc(slot, P.Uses) === 0) throw new Error("program not kept")
    return answer
  } finally {
    programs.close(slot, opened.handle, by)
    expectProgramClosed(calls, opened.handle)
  }
}
/** The program that `slot` runs is a file, which stays open for it. */
export function runsFile(world: World, slot: number): void {
  if (keepProgram(world, slot) !== 0) throw new Error("no program")
  const { kernel } = world
  setProcessWord(kernel, slot, P.Program, kernel.proc(slot, P.Uses))
  setProcessWord(kernel, slot, P.Uses, 0)
}
/**
 * The mask as a program gets it: the quick way first. In TypeScript that one answers only when nothing is left to do. Rust makes the
 * whole change, and leaves what its host does at the end of every call.
 */
export function maskIn(
  { five, calls, seat, kernel }: World,
  how: number,
  set: number,
  old: number,
): number {
  const first = five.quickMask(how, set, old)
  if (first === SLOW) return five.mask(how, set, old)
  const isGone = calls.gone(seat.proc)
  if (kernel.core) return isGone && first === 0 && set !== 0 ? HAS_LEFT : first
  if (first === 0 && (isGone || kernel.deliverable(seat.proc.slot)))
    throw new Error("the quick answer was not all there was to do")
  return first
}

const [SYSTEM, U, V] = USERS as readonly [User, User, User]
const folder = (path: string, mode?: number, owner?: User): Order => ({
  kind: Making.DIRECTORY,
  path,
  ...(mode !== undefined && { mode }),
  ...(owner && { owner }),
})
/** Each of its bytes says how many there are. It belongs to whoever has the directory. */
const file = (path: string, mode: number, size: number): Order => ({
  kind: Making.TEXT,
  path,
  mode,
  bytes: new Uint8Array(size).fill(size),
})
const link = (path: string, target: string): Order => ({ kind: Making.LINK, path, target })
const device = (path: string, number: number): Order => ({
  kind: Making.DEVICE,
  path,
  device: number,
  mode: 0o666,
})
/** A file of three pages. An order has one at most, so the first process writes it. */
export const LONGER = {
  path: "/home/u/file",
  mode: 0o644,
  bytes: new Uint8Array(9000).fill(9000),
} as const
/** What each system of a test begins with. */
export const FURNITURE: readonly Order[] = [
  folder("/bin"),
  folder("/dev"),
  folder("/etc"),
  folder("/home/u", 0o750, U),
  // All below it belongs to whoever has it, but for the last one.
  folder("/home/u/pub/deep"),
  folder("/home/u/pub/deep/er", 0o755, SYSTEM),
  folder("/home/v", 0o700, V),
  folder("/open", 0o777),
  folder("/open/d", 0o777),
  folder("/open/e"),
  folder("/search", 0o711),
  folder("/list", 0o744),
  device("/dev/null", Device.NULL),
  device("/dev/tty", Device.TTY),
  {
    kind: Making.LATER,
    path: "/bin/tool",
    mode: 0o755,
    size: TOOL.length,
    source: TOOL_ENTRY.source,
    isOfImage: true,
  },
  file("/etc/passwd", 0o644, 100),
  file("/etc/shadow", 0o600, 10),
  file("/home/u/ro", 0o444, 20),
  file("/home/u/group", 0o640, 30),
  file("/home/v/secret", 0o644, 5),
  file("/open/a", 0o666, 4096),
  file("/open/b", 0o666, 1),
  file(`/open/${LONG}`, 0o666, 3),
  file("/search/known", 0o644, 2),
  file("/list/seen", 0o644, 2),
  link("/l1", "/etc/passwd"),
  link("/l2", "l1"),
  link("/loop1", "loop2"),
  link("/loop2", "/loop1"),
  link("/homel", "/home/u"),
  link("/up", "../home/./u/../v"),
  link("/nowhere", "/not/there"),
  link("/open/new", "made-through-a-link"),
  link("/open/slash", "/home/u/"),
  link("/open/self", "self/x"),
].concat(
  Array.from({ length: CHAIN }, (_, i) =>
    link(`/chain${i}`, i === 0 ? "/etc/passwd" : `/chain${i - 1}`),
  ),
)

/** What there is to look at in a world or in the host of a Worker. */
interface Audited {
  readonly kernel: Kernel
  readonly files: Files
}
/** After recovering the lock, the host ends the program that was interrupted between steps of a truncate. */
export function endInterruptedCut(kernel: Kernel, slot: number): void {
  if (kernel.proc(slot, P.Cuts) !== 0) endProcess(kernel, slot, 0)
}

/** What else a test file wants to have looked at in every world. */
export const audits: ((world: Audited) => readonly string[])[] = []
/** `own` are the handles that a Worker has for itself. */
export function broken(world: Audited, own: readonly number[] = []): string[] {
  const { kernel, files } = world
  const more = audits.flatMap((audit) => audit(world))
  return auditKernel(kernel).concat(auditFiles(kernel, files, own), check(files), more)
}
/**
 * As on a page without storage: the disk Worker keeps everything itself, a few pages already, and all files together may get so
 * many `pages` more. Without a disk Worker there is nothing to change, because nothing is counted then.
 */
export function keepInMemory({ files }: World, pages: number): void {
  const KEPT = 3
  const { w } = files
  if (w[Head.DURABLE] === Durable.NO) return
  w[Head.DURABLE] = Durable.WORKER
  w[Head.DISK_BLOCKS] = w[Head.DISK_FREE]! + KEPT
  w[mountRow(FIRST_VOLUME) + MountField.LIMIT]! += pages - leftInMemory(w)
}
/**
 * As right after a commit: nothing is on the lists of what the disk lacks, and the slot of a name that was removed is free. Only
 * where no file was freed before, and no name was removed that needs more than its own slot.
 */
export function allWritten({ words, at }: World): void {
  const w = words.subarray(at.base)
  const empty = (
    head: number,
    table: number,
    size: number,
    next: number,
    written?: (row: number) => void,
  ): void => {
    for (let row = w[head]!; row !== END;) {
      const word = table + row * size + next
      const following = w[word]!
      w[word] = 0
      written?.(row)
      row = following
    }
    w[head] = END
  }
  empty(Head.DIRTY_INODES, at.inode, I.WORDS, I.DIRTY)
  empty(Head.DIRTY_DENTRIES, at.dentry, D.WORDS, D.DIRTY, (name) => {
    const isGone = (w[at.dentry + name * D.WORDS + D.LENGTH]! & DentryFlag.GONE) !== 0
    if (isGone) freeSlot(w, at, name)
  })
}
/** The only name in `directory` leaves memory, as when the disk Worker needs its place. */
export function forgetName(world: World, directory: string): void {
  const { store: w, at } = world
  const parent = world.rowOf(directory)
  const row = at.inode + parent * I.WORDS
  const name = w[row + I.FIRST]!
  const entry = at.dentry + name * D.WORDS
  let before = bucketOf(at, w[entry + D.HASH]!, parent)
  while (w[before] !== name) before = at.dentry + w[before]! * D.WORDS + D.BUCKET_NEXT
  w[before] = w[entry + D.BUCKET_NEXT]!
  w[at.inode + w[entry + D.CHILD]! * I.WORDS + I.NAMED]!--
  w[row + I.FIRST] = w[row + I.LAST] = 0
  w[row + I.ABSENT] = 1
  freeSlot(w, at, name)
}
