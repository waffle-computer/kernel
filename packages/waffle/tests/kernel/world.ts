/** A small kernel without programs, on which the five calls can be tried. */
import { GONE as HAS_LEFT } from "../../kernel/abi/calls.ts"
import { SLOW } from "../../kernel/abi/gate.ts"
import { newSeat, type Seat } from "../../kernel/abi/placement.ts"
import { Guest } from "../../kernel/abi/wire.ts"
import {
  beganIn,
  bucketOf,
  check,
  freeSlot,
  COMPUTED,
  DentryField as D,
  DentryFlag,
  Durable,
  END,
  FileType,
  FIRST_VOLUME,
  HandleField as H,
  Head,
  InodeField as I,
  type Layout,
  leftInMemory,
  MountField,
  mountRow,
  PAGE_WORDS,
  PageField,
  PageState,
  SharedStore,
  ROOT_INO,
  SOURCE_WORDS,
  auditFiles,
  BLOCK_BYTES,
  type BellOf,
  CombinedCalls,
  type Lifecycle,
  Device,
  Files,
  Kernel,
  Kind,
  Locks,
  COMMAND_BASE,
  COMMAND_WORDS,
  F,
  FILE_BASE,
  FileKind,
  G,
  I as Pipe,
  MAX_FILES,
  MAX_SOCKETS,
  MAX_TERMINALS,
  ModuleRows as features,
  MOST_PROCS,
  OpenFlag,
  P,
  ProgramFiles,
  PIPE_BASE,
  PROC_BASE,
  ProcState,
  Socket,
  SOCKET_BASE,
  SocketState,
  T,
  TERMINAL_BASE,
  TerminalRow,
  WORD_BYTES,
  WORKER_BASE,
  STARTED_FIELDS,
  type KernelLayout,
  type Sizes,
  kernelLayout,
  newMemory,
  Task,
  fiveCalls,
  type FiveCalls,
} from "./core.ts"
import { SystemImage } from "../../kernel/late/system-image.ts"

const { Fifo, FIFO_BASE, Lock, LOCK_BASE, LOCK_WAIT_BASE, MAX_FIFOS, MAX_LOCKS } = features
export const AT_CWD = -2
/** The Worker whose calls are tried, and one that recovers what it leaves. */
export const WORKER = 1
export const OTHER = 2
/** A Worker that the page gives up. */
export const GONE = 3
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

export interface World {
  readonly seat: Seat<Task>
  readonly guest: Guest
  readonly calls: CombinedCalls
  readonly words: Int32Array
  readonly at: KernelLayout
  readonly kernel: Kernel
  readonly files: SteppedFiles
  readonly tasks: Task[]
  readonly five: FiveCalls
  /** It makes one call and ends. */
  readonly isForOneCall: boolean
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
}
export const answering: Answering = {
  tables: newMemory,
  five: fiveCalls,
  isStepped: true,
  isRepaired: false,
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
  meanwhile: (() => void) | undefined
  beforeLock(): void {
    const { meanwhile } = this
    this.meanwhile = undefined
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
export function opensProgram({ files }: Pick<World, "files">, path: string): void {
  files.actFor(0, 0)
  const handle = files.open(ROOT_INO, path, OpenFlag.PATH, 0)
  if (handle < 0) throw new Error(`no program: ${handle}`)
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
    const page = again || w[Head.PAGE_HIGH]!++
    const row = at.pageTable + page * PageField.WORDS
    if (again === 0) w[Head.PAGES_LEFT]!--
    else w[Head.PAGE_AGAIN] = w[row + PageField.AGAIN]!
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
  return {
    seat,
    guest,
    calls,
    at,
    words: kernel.words,
    kernel,
    files,
    tasks,
    five: answering.five(calls, seat, guest, step),
    isForOneCall: step !== undefined,
  }
}
/** `durable`: changes are noted for a disk Worker, though there is none. */
export function makeWorld(durable = false, pages = CACHE_PAGES, processes = FEW_PROCESSES): World {
  const format = (memory: SharedArrayBuffer, at: KernelLayout): void =>
    SharedStore.format(memory, at, durable)
  return worldOn(format, { pages, processes })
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
  furnish(world.files)
  for (const user of USERS) tasks.push(newTask(world.calls, user))
  world.seat.proc = tasks[0]!
  return world
}

export function newTask(calls: CombinedCalls, { uid, gid }: User): Task {
  const { kernel } = calls
  const slot = kernel.createHost(WORKER)
  // The steps before may have moved or removed it.
  if (calls.enter(slot, ROOT_INO, "/open") !== 0 && calls.enter(slot, ROOT_INO, "/") !== 0)
    throw new Error("no directory to work in")
  kernel.setProc(slot, P.Uid, uid)
  // It stands for a program, which gets no more than one.
  kernel.setProc(slot, P.IsPage, 0)
  kernel.setProc(slot, P.Gid, gid)
  return new Task(slot, kernel.proc(slot, P.Pid))
}

/** The call of the thread `slot` keeps the file of a program, as a start does for another Worker. Answers 0, or why it can't. */
export function keepProgram({ calls, files }: World, slot: number): number {
  calls.actFor(slot)
  const opened = files.open(ROOT_INO, "/bin/tool", OpenFlag.PATH, 0)
  const errno = new ProgramFiles(calls).keep(slot, opened)
  files.close(opened)
  return errno
}
/** The program that `slot` runs is a file, which stays open for it. */
export function runsFile(world: World, slot: number): void {
  if (keepProgram(world, slot) !== 0) throw new Error("no program")
  const { kernel } = world
  kernel.setProc(slot, P.Program, kernel.proc(slot, P.Uses))
  kernel.setProc(slot, P.Uses, 0)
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

/** What furnishes a store, and also the model of one. */
export type Furnished = Pick<
  Files,
  "actFor" | "makeDirs" | "device" | "imageFile" | "putNow" | "symlink" | "chown" | "chmod"
>
export function furnish(files: Furnished): void {
  for (const path of [
    "/bin",
    "/dev",
    "/etc",
    "/home/u/pub/deep/er",
    "/home/v",
    "/open/d",
    "/open/e",
    "/search",
    "/list",
  ])
    files.makeDirs(path)
  files.device("/dev/null", Device.NULL)
  files.device("/dev/tty", Device.TTY)
  files.imageFile("/bin/tool", TOOL_ENTRY.source, TOOL.length)
  const put = (path: string, mode: number, size: number): void =>
    files.putNow(path, new Uint8Array(size).fill(size), mode)
  put("/etc/passwd", 0o644, 100)
  put("/etc/shadow", 0o600, 10)
  put("/home/u/file", 0o644, 9000)
  put("/home/u/ro", 0o444, 20)
  put("/home/u/group", 0o640, 30)
  put("/home/v/secret", 0o644, 5)
  put("/open/a", 0o666, 4096)
  put("/open/b", 0o666, 1)
  put(`/open/${LONG}`, 0o666, 3)
  put("/search/known", 0o644, 2)
  put("/list/seen", 0o644, 2)
  const links: Readonly<Record<string, string>> = {
    "/l1": "/etc/passwd",
    "/l2": "l1",
    "/loop1": "loop2",
    "/loop2": "/loop1",
    "/homel": "/home/u",
    "/up": "../home/./u/../v",
    "/nowhere": "/not/there",
    "/open/new": "made-through-a-link",
    "/open/slash": "/home/u/",
    "/open/self": "self/x",
  }
  for (const [path, target] of Object.entries(links)) files.symlink(target, ROOT_INO, path)
  for (let i = 0; i < CHAIN; i++)
    files.symlink(i === 0 ? "/etc/passwd" : `/chain${i - 1}`, ROOT_INO, `/chain${i}`)
  for (const path of [
    "/home/u",
    "/home/u/pub",
    "/home/u/pub/deep",
    "/home/u/file",
    "/home/u/ro",
    "/home/u/group",
  ])
    files.chown(ROOT_INO, path, 1000, 100)
  for (const path of ["/home/v", "/home/v/secret"]) files.chown(ROOT_INO, path, 1001, 100)
  const modes: Readonly<Record<string, number>> = {
    "/home/u": 0o750,
    "/home/v": 0o700,
    "/open": 0o777,
    "/open/d": 0o777,
    "/open/e": 0o755,
    "/search": 0o711,
    "/list": 0o744,
  }
  for (const [path, mode] of Object.entries(modes)) files.chmod(ROOT_INO, path, mode)
}

// ---- Comparing ----

const MOST = 12
const AFTER_TERMINALS = TERMINAL_BASE + MAX_TERMINALS * T.WORDS
const upTo = (count: number): number[] => Array.from({ length: count }, (_, i) => i)
/** All tables, without the data blocks of the kernel. */
export interface Tables {
  readonly at: KernelLayout
  readonly kernel: Int32Array
  readonly store: Int32Array
  /** Those blocks of the kernel that have the rows of watches on files. */
  readonly watches: Int32Array[]
}
const BLOCK_WORDS = BLOCK_BYTES / WORD_BYTES
const { FileWatch, Watching, WATCHING_BASE } = features
/** So many rows were used, of which some may be free again. */
const watchWords = (kernel: Int32Array): number =>
  kernel[WATCHING_BASE + Watching.High]! * FileWatch.WORDS
function watchBlocks(words: Int32Array, at: KernelLayout): Int32Array[] {
  const count = Math.ceil(watchWords(words) / BLOCK_WORDS)
  const first = WATCHING_BASE + Watching.Blocks
  return Array.from(words.subarray(first, first + count), (block) => {
    const from = at.blockBytes / WORD_BYTES + (block - 1) * BLOCK_WORDS
    return words.subarray(from, from + BLOCK_WORDS)
  })
}
export function tablesOf({ words, at }: World): Tables {
  return {
    at,
    kernel: words.subarray(0, at.ringBytes / WORD_BYTES),
    store: words.subarray(at.base, at.base + at.page + at.pages * PAGE_WORDS),
    get watches() {
      return watchBlocks(words, at)
    },
  }
}
export function copyOf({ at, kernel, store, watches }: Tables): Tables {
  return {
    at,
    kernel: kernel.slice(),
    store: store.slice(),
    watches: watches.map((block) => block.slice()),
  }
}
/**
 * Puts every word of `from` there, also those of the blocks that it has. Whoever copies at each step keeps one copy, because to make
 * one takes longer than to fill it.
 */
export function copyInto(into: Tables, { kernel, store, watches }: Tables): void {
  into.kernel.set(kernel)
  into.store.set(store)
  // In a system these are the blocks that its tables name now. A copy may have had more or less of them.
  const blocks = into.watches
  for (const [i, block] of watches.entries()) {
    const own = blocks[i]
    if (own) own.set(block)
    else blocks.push(block.slice())
  }
  blocks.length = watches.length
}
let restored = 0
/** More than one call can add to a version word. */
const VERSIONS = 1 << 14
/**
 * Put the tables back. Version words go on, also those of rows that were free, so that nobody takes what it remembers from in
 * between for right.
 */
export function restore(into: Tables, from: Tables): void {
  copyInto(into, from)
  restored = (restored + VERSIONS) | 0
  const { at } = into
  into.store[Head.NAMES]! += restored
  into.store[Head.MOVED]! += restored
  for (let ino = 0; ino < at.inodes; ino++)
    into.store[at.inode + ino * I.WORDS + I.SEQ]! += restored
}

interface Table {
  readonly name: string
  readonly of: "kernel" | "store" | "watches"
  readonly from: number
  readonly rows: number
  readonly words: number
  /** Fields that mean nothing in a row which is free, as `isFree` says. */
  readonly idle?: readonly number[]
  /** Fields that mean nothing in one that is not. */
  readonly busy?: readonly number[]
  readonly isFree?: (table: Int32Array, row: number) => boolean
  /** Whether a field means nothing because of what else its row says. */
  readonly isUnused?: (table: Int32Array, row: number, field: number) => boolean
  /** Fields that hold a time of day, or a note that says nothing about the system. */
  readonly times?: readonly number[]
}
interface Feature extends Pick<Table, "name" | "words" | "isUnused"> {
  readonly first: number
  readonly count: number
  /** The field that is 0 in a free row. */
  readonly state: number
}
/** Who stands beside a watch among those with something to tell means nothing while it isn't one of them. */
const isNeighbourOfNone = (table: Int32Array, row: number, field: number): boolean =>
  (field === features.Watch.NextReady || field === features.Watch.PreviousReady) &&
  table[row + features.Watch.IsReady] === 0
/** Rows of what programs wait for like files. */
const FEATURES: readonly Feature[] = [
  {
    name: "eventfd",
    first: features.EVENT_BASE,
    words: features.Event.WORDS,
    count: features.MAX_EVENTS,
    state: features.Event.State,
  },
  {
    name: "timerfd",
    first: features.TIMER_BASE,
    words: features.Timer.WORDS,
    count: features.MAX_TIMERS,
    state: features.Timer.State,
  },
  {
    name: "signalfd",
    first: features.SIGNAL_BASE,
    words: features.SignalFile.WORDS,
    count: features.MAX_SIGNAL_FILES,
    state: features.SignalFile.State,
  },
  {
    name: "epoll",
    first: features.EPOLL_BASE,
    words: features.Epoll.WORDS,
    count: features.MAX_EPOLLS,
    state: features.Epoll.State,
  },
  {
    name: "watch",
    first: features.WATCH_BASE,
    words: features.Watch.WORDS,
    count: features.MAX_WATCHES,
    state: features.Watch.Epoll,
    isUnused: isNeighbourOfNone,
  },
  {
    name: "inotify",
    first: features.INOTIFY_BASE,
    words: features.Inotify.WORDS,
    count: features.MAX_INOTIFY,
    state: features.Inotify.State,
  },
  {
    name: "process file",
    first: features.PROCESS_FILE_BASE,
    words: features.ProcessFile.WORDS,
    count: features.MAX_PROCESS_FILES,
    state: features.ProcessFile.Life,
  },
]
/** What a new file fills in. The other fields are as they have to be in a free inode already. */
const IDLE_INODE = [
  I.UID,
  I.GID,
  I.NLINK,
  I.SIZE,
  I.SIZE + 1,
  I.ATIME,
  I.ATIME + 1,
  I.MTIME,
  I.MTIME + 1,
  I.CTIME,
  I.CTIME + 1,
  I.CONTENTS,
  I.CONTENTS + 1,
  I.VOLUME,
  I.AUX,
  I.NAMED,
  I.FILE,
  I.ABOVE,
  I.COOKIE,
]
/** What a Worker fills in while it has taken a page for a long write, except on the list for the disk. */
const IDLE_HELD = [
  PageField.NEXT,
  PageField.INODE,
  PageField.INDEX,
  PageField.PLACE,
  PageField.USED,
]
const isOnlyHeld = (state: number): boolean =>
  (state & PageState.HELD) !== 0 && (state & PageState.DIRTY) === 0
const IDLE_NAME = Array.from({ length: D.WORDS }, (_, field) => field).filter(
  (field) => field !== D.PARENT && field !== D.NEXT,
)
/** Slots for names that nobody has. Those that hold the rest of a long name have no parent either, so only the list tells. */
function freeNames({ at, store }: Tables): Set<number> {
  const free = new Set<number>()
  for (let d = store[Head.DENTRY_FREE]!; d !== 0; d = store[at.dentry + d * D.WORDS + D.NEXT]!)
    free.add(at.dentry + d * D.WORDS)
  for (let d = store[Head.DENTRY_HIGH]!; d < at.dentries; d++) free.add(at.dentry + d * D.WORDS)
  return free
}
/** Where the pages begin that no file has. A change that was taken back may have left bytes in them, and those mean nothing. */
export function unusedPages({ at, store }: Tables): Set<number> {
  const wordOf = (page: number, field: PageField): number =>
    store[at.pageTable + page * PageField.WORDS + field]!
  const unused = new Set<number>()
  const add = (page: number): void => void unused.add(at.page + page * PAGE_WORDS)
  for (let page = store[Head.PAGE_FREE]!; page !== 0; page = wordOf(page, PageField.NEXT)) add(page)
  for (let page = store[Head.PAGE_HIGH]!; page < at.pages; page++) add(page)
  // These are still on the list for the disk.
  for (let page = 1; page < store[Head.PAGE_HIGH]!; page++)
    if (wordOf(page, PageField.STATE) & PageState.DROPPED) add(page)
  return unused
}
/** A page says which one follows it on the list of those to take again, also when it isn't on that list any more. */
export function clearOldLinks({ at, store }: Tables): void {
  const linkOf = (page: number): number => at.pageTable + page * PageField.WORDS + PageField.AGAIN
  const listed = new Set<number>()
  for (let page = store[Head.PAGE_AGAIN]!; page !== 0; page = store[linkOf(page)]!) listed.add(page)
  for (let page = 1; page < at.pages; page++) if (!listed.has(page)) store[linkOf(page)] = 0
}
/**
 * Free rows of open files say what they were when they were in use, and only Rust takes one for a call that cuts a long file by its
 * name. The hint says where to look for a free one, so all that counts is which one that finds.
 */
export function clearFreeFiles({ kernel: words }: Tables): void {
  const isFree = (file: number): boolean =>
    words[FILE_BASE + file * F.WORDS + F.Kind] === FileKind.Free
  const free = upTo(MAX_FILES).filter(isFree)
  for (const file of free)
    for (const field of [F.Refs, F.Flags, F.Target, F.Aux, F.Mark])
      words[FILE_BASE + file * F.WORDS + field] = 0
  const hint = words[G.FileHint]!
  words[G.FileHint] = free.find((file) => file >= hint) ?? free[0] ?? 0
}
/**
 * Free handles say what they were when they were in use, and only TypeScript takes one for a call that works on a file by its name. When
 * the list was empty that is the next one after all that were ever used, and it is the last of the list from then on.
 */
export function clearFreeHandles({ at, store }: Tables): void {
  const rowOf = (handle: number): number => at.handle + handle * H.WORDS
  const free: number[] = []
  for (let handle = store[Head.HANDLE_FREE]!; handle !== 0; handle = store[rowOf(handle) + H.NEXT]!)
    free.push(handle)
  for (; free.length > 0 && free.at(-1) === store[Head.HANDLE_HIGH]! - 1; free.pop())
    store[Head.HANDLE_HIGH]!--
  for (let handle = store[Head.HANDLE_HIGH]!; handle < at.handles; handle++)
    store.fill(0, rowOf(handle), rowOf(handle) + H.WORDS)
  store[Head.HANDLE_FREE] = free[0] ?? 0
  free.forEach((handle, i) => {
    store.fill(0, rowOf(handle), rowOf(handle) + H.WORDS)
    store[rowOf(handle) + H.NEXT] = free[i + 1] ?? 0
  })
  // One in use still says which came after it in the list.
  const isFree = new Set(free)
  for (let handle = 1; handle < store[Head.HANDLE_HIGH]!; handle++)
    if (!isFree.has(handle)) store[rowOf(handle) + H.NEXT] = 0
}
/**
 * By which name a file was opened. Only Rust notes that, for `/proc/PID/fd/N`. The core in TypeScript says any name of the file, as it
 * always did, because it goes when the last call is in Rust. `core/repaired.ts` and `core/terminal-names.ts` have the cases for it.
 */
export function clearOpenedNames({ at, store, kernel: words }: Tables): void {
  for (let row = FILE_BASE; row < FILE_BASE + MAX_FILES * F.WORDS; row += F.WORDS)
    if (words[row + F.Kind] === Kind.TERMINAL) words[row + F.Aux] = 0
  for (let handle = 1; handle < store[Head.HANDLE_HIGH]!; handle++) {
    const row = at.handle + handle * H.WORDS
    const ino = store[row + H.INODE]!
    // Of a file of `/proc` this word says how far somebody has read.
    if (ino < COMPUTED && !isDirectoryIn(store, at, ino)) store[row + H.DIR_AT] = 0
  }
}
/** The modes of terminals. Only Rust has them, see `core/terminal-names.ts`. TypeScript goes before it would need them. */
export function clearTerminalModes(words: Int32Array): void {
  for (let terminal = 0; terminal < MAX_TERMINALS; terminal++)
    words[TERMINAL_BASE + terminal * T.WORDS + TerminalRow.Mode] = 0
}
const isDirectoryIn = (store: Int32Array, at: Layout, ino: number): boolean =>
  ino > 0 && ino < COMPUTED && store[at.inode + ino * I.WORDS + I.MODE]! >>> 16 === FileType.DIR
/** Where an open directory was listed last is only a hint, and TypeScript stores it in no step. */
export function clearListHints({ at, store }: Tables): void {
  for (let handle = 1; handle < at.handles; handle++)
    store[at.handle + handle * H.WORDS + H.DIR_AT] = 0
}
/**
 * Bytes behind the end of a file mean nothing either, and whoever makes it longer clears them first. A page that a write gave back
 * half full can have some.
 */
function tailsOf({ at, store }: Tables): readonly Uint8Array[] {
  const PAGE_BYTES = PAGE_WORDS * WORD_BYTES
  const bytes = new Uint8Array(store.buffer, store.byteOffset, store.byteLength)
  const numbers = new Float64Array(store.buffer, store.byteOffset, store.length >> 1)
  const tails: Uint8Array[] = []
  for (let page = 1; page < store[Head.PAGE_HIGH]!; page++) {
    const row = at.pageTable + page * PageField.WORDS
    const [ino, index] = [store[row + PageField.INODE]!, store[row + PageField.INDEX]!]
    if (ino <= 0 || index < 0) continue
    const size = numbers[(at.inode + ino * I.WORDS + I.SIZE) / 2]!
    const used = Math.min(Math.max(size - index * PAGE_BYTES, 0), PAGE_BYTES)
    const start = (at.page + page * PAGE_WORDS) * WORD_BYTES
    tails.push(bytes.subarray(start + used, start + PAGE_BYTES))
  }
  return tails
}
export function clearBehindEnds(tables: Tables): void {
  for (const tail of tailsOf(tables)) tail.fill(0)
}
const CLEAR = new Uint8Array(PAGE_WORDS * WORD_BYTES)
/** At most a page. */
function isClear(bytes: Uint8Array): boolean {
  if (typeof Buffer === "undefined") return bytes.every((byte) => byte === 0)
  return Buffer.compare(bytes, CLEAR.subarray(0, bytes.length)) === 0
}
function withoutTails(tables: Tables): Tables {
  if (tailsOf(tables).every(isClear)) return tables
  const copy = copyOf(tables)
  clearBehindEnds(copy)
  return copy
}
const PAGE_FIELDS = upTo(PAGE_WORDS)
/** Whoever gets the row of a process next writes what `/proc` tells about it anew. */
const hasNoProcess = (table: Int32Array, row: number): boolean =>
  table[PROC_BASE + ((row - COMMAND_BASE) / COMMAND_WORDS) * P.WORDS + P.State] === ProcState.Free
/** What is behind the name of a socket. */
const isBehindName = (table: Int32Array, row: number, field: number): boolean =>
  field >= Socket.Name + Math.ceil(table[row + Socket.NameLength]! / WORD_BYTES)
/** `Own` says who made these, or whom a FIFO has met. In the row of any other file it is what the last one has left there. */
const WITH_OWN: readonly number[] = [FileKind.PipeRead, FileKind.PipeWrite, Kind.SOCKET, Kind.FIFO]
const isLeftByAnother = (table: Int32Array, row: number, field: number): boolean =>
  field === F.Own && !WITH_OWN.includes(table[row + F.Kind]!)
/** Of the head: when the lock was used and who lost it, for the message when it was misused. Only TypeScript notes that. */
const LOCK_NOTES = [Head.WORK_AT, Head.STOP_AT, Head.LOST_BY, Head.LOST_TO, Head.LOST_AT]
/** Of the head: how often something changed on names, and where. It only has to be even while nothing changes. */
function isVersion(at: Layout, word: number): boolean {
  if (word === Head.NAMES || word === Head.MOVED) return true
  return word >= at.inode && word < at.dentry && (word - at.inode) % I.WORDS === I.SEQ
}

/**
 * Takes what waits for the first thread alone for what waits for its process. In Rust that is told apart, as on Linux, and in
 * TypeScript only while there is a second thread. `core/repaired.ts` has the cases for it.
 */
export function joinWaiting({ kernel: words, at }: Tables): void {
  for (let slot = 0; slot < at.processes; slot++) {
    const row = PROC_BASE + slot * P.WORDS
    if (words[row + P.Home] !== slot) continue
    words[row + P.Shared]! |= words[row + P.Pending]!
    words[row + P.Pending] = 0
  }
}

/** Only a row that differs asks for some things, and most have none. */
function once<T>(make: () => T): () => T {
  let made: T | undefined
  return () => (made ??= make())
}
/** So many words are compared in one go. */
const STRETCH = 65536
/** Where words differ, the next one that does is often as near as this. */
const NEAR = 64
/** Whether both are the same there. Without `Buffer`, as in a browser, nobody knows it yet. */
function isSame(one: Int32Array, two: Int32Array, from: number, end: number): boolean {
  if (typeof Buffer === "undefined") return false
  const bytes = ({ buffer, byteOffset }: Int32Array): Buffer =>
    Buffer.from(buffer, byteOffset + from * WORD_BYTES, (end - from) * WORD_BYTES)
  return Buffer.compare(bytes(one), bytes(two)) === 0
}
/** The first word from `from` on that differs, or `end`. Nearly all of them are the same, so a long test spends its time here. */
export function nextDifference(
  one: Int32Array,
  two: Int32Array,
  from: number,
  end: number,
): number {
  let stop = Math.min(end, from + NEAR)
  let word = from
  while (word < end) {
    while (word < stop && one[word] === two[word]) word++
    if (word < stop) return word
    stop = Math.min(end, word + STRETCH)
    if (isSame(one, two, word, stop)) word = stop
  }
  return end
}

/** The rows of watches on files that were used, one behind the other. */
function watchRows({ kernel, watches }: Tables): Int32Array {
  const rows = new Int32Array(watchWords(kernel))
  for (const [i, block] of watches.entries()) {
    const from = i * BLOCK_WORDS
    rows.set(block.subarray(0, rows.length - from), from)
  }
  return rows
}
/**
 * Every word that differs, by table, row and place. `undone`: one of them is what an undo left. Then words that nobody
 * looks at may differ, because a change need not note those: fields of free rows, where to look for one, how often
 * the disk was told, and a time that was taken and not used.
 */
export function differences(left: Tables, right: Tables, undone = false): string[] {
  // Of the bytes behind the end of a file some may be cleared by now.
  const [a, b] = undone ? [withoutTails(left), withoutTails(right)] : [left, right]
  const { at } = a
  const [watchesA, watchesB] = [watchRows(a), watchRows(b)]
  const [freeA, freeB] = [once(() => freeNames(a)), once(() => freeNames(b))]
  const [unusedA, unusedB] = [once(() => unusedPages(a)), once(() => unusedPages(b))]
  const tables: readonly Table[] = [
    {
      name: "globals",
      of: "kernel",
      from: 0,
      rows: 1,
      words: G.WORDS,
      idle: [G.FileHint, G.PipeHint],
      isFree: () => true,
    },
    // Who gets the row next clears its descriptors up to the highest one that was used.
    {
      name: "process",
      of: "kernel",
      from: PROC_BASE,
      rows: at.processes,
      words: P.WORDS,
      idle: upTo(P.WORDS),
      isFree: (table, row) => table[row + P.State] === ProcState.Free,
    },
    {
      name: "file",
      of: "kernel",
      from: FILE_BASE,
      rows: MAX_FILES,
      words: F.WORDS,
      idle: [F.Refs, F.Flags, F.Target, F.Aux, F.Own],
      isFree: (table, row) => table[row + F.Kind] === FileKind.Free,
      isUnused: isLeftByAnother,
    },
    {
      name: "pipe",
      of: "kernel",
      from: PIPE_BASE,
      rows: at.pipes,
      words: Pipe.WORDS,
      idle: upTo(Pipe.WORDS),
      isFree: (table, row) => table[row + Pipe.State] === 0,
    },
    {
      name: "workers and blocks",
      of: "kernel",
      from: WORKER_BASE,
      rows: 1,
      words: TERMINAL_BASE - WORKER_BASE,
    },
    {
      name: "terminal",
      of: "kernel",
      from: TERMINAL_BASE,
      rows: MAX_TERMINALS,
      words: T.WORDS,
      idle: upTo(T.WORDS),
      isFree: (table, row) => table[row + T.State] === 0,
    },
    {
      name: "memories",
      of: "kernel",
      from: AFTER_TERMINALS,
      rows: 1,
      words: COMMAND_BASE - AFTER_TERMINALS,
    },
    {
      name: "command",
      of: "kernel",
      from: COMMAND_BASE,
      rows: MOST_PROCS,
      words: COMMAND_WORDS,
      times: STARTED_FIELDS,
      idle: upTo(COMMAND_WORDS),
      isFree: hasNoProcess,
    },
    ...FEATURES.map(({ name, first, words, count, state, isUnused }) => ({
      name,
      of: "kernel" as const,
      from: first,
      rows: count,
      words,
      idle: upTo(words),
      isFree: (table: Int32Array, row: number) => table[row + state] === 0,
      isUnused,
    })),
    {
      name: "socket",
      of: "kernel",
      from: SOCKET_BASE,
      rows: MAX_SOCKETS,
      words: Socket.WORDS,
      idle: upTo(Socket.WORDS),
      isFree: (table, row) => table[row + Socket.State] === SocketState.FREE,
      isUnused: isBehindName,
    },
    {
      name: "lock",
      of: "kernel",
      from: LOCK_BASE,
      rows: MAX_LOCKS,
      words: Lock.WORDS,
      idle: upTo(Lock.WORDS),
      isFree: (table, row) => table[row + Lock.Kind] === 0,
    },
    {
      name: "waiting for locks",
      of: "kernel",
      from: LOCK_WAIT_BASE,
      rows: 1,
      words: FIFO_BASE - LOCK_WAIT_BASE,
    },
    {
      name: "FIFO",
      of: "kernel",
      from: FIFO_BASE,
      rows: MAX_FIFOS,
      words: Fifo.WORDS,
      idle: [Fifo.Pipe],
      isFree: (table, row) => table[row + Fifo.Inode] === 0,
    },
    {
      name: "watches on files",
      of: "kernel",
      from: features.WATCHING_BASE,
      rows: 1,
      words: features.NETWORK_BASE - features.WATCHING_BASE,
    },
    {
      name: "network and apps",
      of: "kernel",
      from: features.NETWORK_BASE,
      rows: 1,
      words: features.PROCESS_FILE_BASE - features.NETWORK_BASE,
    },
    {
      name: "after the process files",
      of: "kernel",
      from: features.PROCESS_FILES_OPEN,
      rows: 1,
      words: PROC_BASE - features.PROCESS_FILES_OPEN,
    },
    {
      name: "watch on a file",
      of: "watches",
      from: 0,
      rows: Math.min(watchesA.length, watchesB.length) / FileWatch.WORDS,
      words: FileWatch.WORDS,
      idle: [FileWatch.Number, FileWatch.Inode, FileWatch.Mask, FileWatch.NextHere],
      isFree: (table, row) => table[row + FileWatch.Owner] === 0,
    },
    {
      name: "store head",
      of: "store",
      from: 0,
      rows: 1,
      words: at.undo,
      times: LOCK_NOTES,
      idle: [Head.CHANGES, Head.DISK_WAKE, Head.LATEST, Head.LATEST + 1],
      isFree: () => true,
    },
    { name: "bucket", of: "store", from: at.buckets, rows: at.bucketMask + 1, words: 1 },
    {
      name: "inode",
      of: "store",
      from: at.inode,
      rows: at.inodes,
      words: I.WORDS,
      idle: IDLE_INODE,
      isFree: (table, row) => table[row + I.MODE] === 0,
    },
    {
      name: "dentry",
      of: "store",
      from: at.dentry,
      rows: at.dentries,
      words: D.WORDS,
      idle: IDLE_NAME,
      isFree: (table, row) => (table === a.store ? freeA : freeB)().has(row),
    },
    {
      name: "handle",
      of: "store",
      from: at.handle,
      rows: at.handles,
      words: H.WORDS,
      idle: [H.FLAGS, H.OWNER, H.FLOCK, H.DIR_AT, H.POSITION, H.POSITION + 1],
      busy: [H.NEXT],
      isFree: (table, row) => table[row + H.INODE] === 0,
    },
    {
      name: "page entry",
      of: "store",
      from: at.pageTable,
      rows: at.pages,
      words: PageField.WORDS,
      idle: IDLE_HELD,
      busy: [PageField.USED],
      isFree: (table, row) => isOnlyHeld(table[row + PageField.STATE]!),
    },
    {
      name: "page",
      of: "store",
      from: at.page,
      rows: Math.max(a.store[Head.PAGE_HIGH]!, b.store[Head.PAGE_HIGH]!),
      words: PAGE_WORDS,
      idle: PAGE_FIELDS,
      isFree: (table, row) => (table === a.store ? unusedA : unusedB)().has(row),
    },
  ]
  const bad: string[] = []
  for (const { name, of, from, rows, words, idle, busy, isFree, isUnused, times } of tables) {
    const [one, two] = of === "watches" ? [watchesA, watchesB] : [a[of], b[of]]
    const end = from + rows * words
    const next = (word: number): number => nextDifference(one, two, word, end)
    for (let word = next(from); word < end && bad.length < MOST; word = next(word + 1)) {
      if (of === "store" && isVersion(at, word) && ((one[word]! | two[word]!) & 1) === 0) continue
      const field = (word - from) % words
      const row = word - field
      if (times?.includes(field)) continue
      if (
        undone &&
        isFree &&
        isFree(one, row) === isFree(two, row) &&
        (isFree(one, row) ? idle : busy)?.includes(field)
      )
        continue
      if (undone && isUnused?.(one, row, field) && isUnused(two, row, field)) continue
      bad.push(`${name} ${(row - from) / words}, word ${field}: ${one[word]} and ${two[word]}`)
    }
  }
  return bad
}
/** What there is to look at in a world or in the host of a Worker. */
interface Audited {
  readonly kernel: Kernel
  readonly files: Files
}
/** What else a test file wants to have looked at in every world. */
export const audits: ((world: Audited) => readonly string[])[] = []
/** `own` are the handles that a Worker has for itself. */
export function broken(world: Audited, own: readonly number[] = []): string[] {
  const { kernel, files } = world
  const more = audits.flatMap((audit) => audit(world))
  return kernel.audit().concat(auditFiles(kernel, files, own), check(files), more)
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
export function forgetName({ files }: Pick<World, "files">, directory: string): void {
  const { w, at } = files
  const parent = files.find(ROOT_INO, directory, true)
  if (parent < 0) throw new Error(`no directory: ${parent}`)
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
