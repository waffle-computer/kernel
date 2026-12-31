/**
 * A Worker that ends in the middle of `fork`, `exit`, `wait`, `pipe`, `read` or `write`, tried at every step. Another Worker
 * then undoes or finishes the change, and ends the programs of the lost one. The same is asked of both versions of the core, and
 * of a Worker that goes on after such a call, as when a stack is full.
 */
import { makeForPage } from "./page-terminals.ts"
import { HostSignals } from "../host-signals.ts"
import { LOCKED, replaceLocked, requireRanges } from "./locked-file.ts"
import { requiredVolumes } from "./volume-calls.ts"
import { makeTask, type Task } from "../../../kernel/worker/task/task.ts"
import { PageFileRows } from "../../../kernel/core/page-file-rows.ts"
import { comparisonKernel, completed } from "../host-reply.ts"
import type { HostCalls } from "../../../kernel/core/host-calls.ts"
import type { Scheduler } from "../../../kernel/core/host/scheduler.ts"
import { setProcessWord, endProcess, forkChild } from "../processes.ts"
import { ALL_ROOM, giveMemory, GROWTH_LIMITS, needs, memoryCalls } from "../given-memory.ts"
import { addedTo } from "../../../kernel/core-install.ts"
import {
  EINTR,
  FdFlag,
  FT_DIR,
  Open,
  Resource,
  SignalMode,
  WaitOption,
  Whence,
} from "../../../kernel/abi/wire.ts"
import { answerOf, valueOf } from "../../../kernel/core/reply.ts"
import { Answer } from "../../../kernel/core/shared-numbers.ts"
import { AREA } from "../../../kernel/core/area.ts"
import { areaOf } from "../../../kernel/core/tables.ts"
import { DupFlag, Device } from "../../../kernel/abi/file-calls.ts"
import type { RustCore } from "../../../kernel/core/core.ts"
import {
  LAST_PID,
  MAX_WORKERS,
  MOST_BLOCKS,
  MOST_PIPES,
  BLOCK_BYTES,
  DISK_OWNER,
  F,
  G,
  Job,
  KEPT_BLOCKS,
  M,
  MEMORY_BASE,
  MOST_PROCS,
  NONE,
  P,
  PIPE_BYTES,
  PROC_BASE,
  ProcState,
  QUEUE_BASE,
  Signal,
  THREAD_OVER,
  W,
  WORKER_BASE,
} from "../../../kernel/tables/layout.ts"
import {
  DiskState,
  IS_RETIRED,
  InodeField,
  PAGE,
  PAGE_WORDS,
  STEP_LOOKS,
  Head,
} from "../../../kernel/tables/store.ts"
import { MaskChange, Ready } from "../../../kernel/tables/process.ts"
import { Ctl } from "../../../kernel/tables/events.ts"
import { LockMode } from "../../../kernel/tables/file-locks.ts"
import { Network, NETWORK_BASE } from "../../../kernel/tables/rows.ts"
import { Hand } from "../../../../../lab/combined/core/cases.ts"
import type { PartResult } from "../../../../../lab/combined/core/parts.ts"
import {
  abandonCall,
  Fate,
  repair,
  type Stop,
  stopEverywhere,
  STOPS,
  tryAll,
} from "../../../../../lab/combined/core/stops.ts"
import { BLOCK_BASE, type Kernel, Proc } from "../core.ts"
import {
  copyInto,
  copyOf,
  differences,
  restore,
  type Tables,
  tablesOf,
} from "../compared-tables.ts"
import {
  broken,
  clock,
  endInterruptedCut,
  GONE,
  LONG,
  newWorker,
  opensProgram,
  OTHER,
  runsFile,
  takesPages,
  WORKER,
  type World,
} from "../world.ts"
import { comparisonFiles, lockFifoInTypeScript } from "../in-typescript.ts"
import { toRead, toWrite } from "./polling.ts"
import { auditAdded, Command, dropOldNotes, FIFO, Flock, makeFifo } from "./added.ts"
import {
  access,
  chdir,
  chmod,
  closeAtExec,
  fchdir,
  fchmod,
  closesAtExec,
  fill,
  flock,
  forgetMoved,
  handles,
  joinApp,
  fillAt,
  fillText,
  fstat,
  kill,
  killGroup,
  leaves,
  link,
  locksAll,
  list,
  lock,
  mkdir,
  mkfifo,
  moved,
  openAs,
  parking,
  pipe,
  poll,
  read,
  readAt,
  readlink,
  readOverList,
  rename,
  renumber,
  resize,
  Rights,
  rmdir,
  save,
  saveAll,
  seek,
  setTimes,
  setTimesOpen,
  setFlags,
  setLimits,
  setpgid,
  setsid,
  signal,
  stat,
  symlink,
  truncate,
  threadExit,
  threadKill,
  umask,
  unlink,
  wait,
  waitAt,
  waits,
  wakeAt,
  write,
} from "./programs.ts"
import { dropNotedEnds, withOwnEnd } from "../how-it-ends.ts"
import { OUTSIDE_STOPS } from "./outside-changes.ts"
import { TOLD_ENDS, TOLD_STOPS } from "./told.ts"
import { eventStops, followed, watchAll } from "./event-stops.ts"
import { Image, programOf, standsFor } from "./image.ts"
import { MASTER, terminal, TERMINAL_ENDS, TERMINAL_STOPS } from "./terminals.ts"
import { hasDeleted, hasLongDeleted, LAST_CLOSES } from "./last-close.ts"
import { HOST_STOPS, setAlarmOf } from "./stopped-hosts.ts"
import { eventsOf } from "./eventful.ts"
import {
  SOCKET_ENDS,
  SOCKET_STOPS,
  SOCKETS_KEEP_FIRST,
  SOCKETS_ONLY_IN_RUST,
} from "./stopped-sockets.ts"
import { askDisk, DiskLoss, readsFromDisk } from "./disk-loss.ts"
import { DISK_STOPS } from "./stopped-disk.ts"
import { EDGE, EventProgram, setOf } from "./eventful-program.ts"
import { GATEWAY_STOPS } from "./stopped-gateways.ts"
import { Timing } from "./timers.ts"
import { WATCH_ENDS, watchStops } from "./watch-stops.ts"
import { Watching } from "./watching.ts"
import { WatchProgram } from "./watching-program.ts"
import { auditEpolls } from "../audit/epolls.ts"
import { auditWatches } from "../audit/watches.ts"

class Stopped extends Error {}

const TIMER_BYTES = 8
/** More than goes over the stage. */
const LONG_WRITE = 20_000
const INTERRUPTED_WRITE = "what an exception has left of a long write"
const LONG_MS = 1e9
/** How large a core dump may be: a limit that is only remembered. */
const CORE = 4
/** Where a thread waits. */
const WORD = 64
const NAMES_COME = "/open/names"
/** Why some calls have no step at which their Worker can be lost. */
const ONE_LOOK = "it looks once, without the lock, and changes nothing"

// ---- Processes ----

/** A child of the calling process, in the Worker that is not lost. */
function child(h: Hand, worker: number = OTHER): Task {
  const { kernel } = h.world
  const slot = forkChild(kernel, h.task.slot)
  if (slot < 0) throw new Error(`fork: ${slot}`)
  const task = makeTask(slot, kernel.proc(slot, P.Pid))
  setProcessWord(kernel, slot, P.Worker, worker)
  return task
}
function thread(h: Hand, runs: boolean): number {
  h.world.jobs.addModule(0, Job.Thread)
  h.world.jobs.begin()
  h.world.jobs.setIdle(false)
  const { slot } = h.task
  const number = h.world.programs.spawnThread(slot, 0, 0)
  if (number < 0) throw new Error(`a thread: ${number}`)
  h.task.threaded = true
  if (!runs) return NONE
  const at = h.world.jobs.nextJob()
  if (at === NONE) throw new Error("nobody took the thread")
  h.world.jobs.finishJob(at)
  return at
}
function as(h: Hand, task: Task): Hand {
  h.world.seat.proc = task
  return h
}
function going(h: Hand, act: (task: Task) => void, task: Task): void {
  const { proc } = h.world.seat
  h.world.seat.proc = task
  act(task)
  h.world.seat.proc = proc
}

/** A thread waits for what comes through a pipe, which is empty. */
function readsInVain(h: Hand): void {
  pipe(h)
  const reader = makeTask(thread(h, true), h.task.pid, h.task.slot)
  going(h, () => waits(() => read(h, 0, 100)), reader)
}

/** Somebody else takes all blocks that are to be had. What comes back gives them back. */
function takeBlocks(h: Hand): () => void {
  const { jobs, at, words } = h.world
  const bytes = (at.blocks - KEPT_BLOCKS - words[G.Blocks]!) * BLOCK_BYTES
  const first = jobs.reserve(child(h).slot, bytes)
  return () => jobs.releaseBlocks(first, bytes)
}

/** The caller and another process each have the same file open, as the first descriptor. */
function opened(h: Hand): Task {
  const other = child(h)
  const open = (): void => {
    const fd = openAs(h, LOCKED, Rights.BOTH)
    if (fd !== 0) throw new Error(`expected the first descriptor for the lock, got ${fd}`)
  }
  open()
  going(h, open, other)
  return other
}
/** The caller writes into a FIFO and another process reads from it, each with its first descriptor. */
function openEnds(h: Hand): Task {
  const reader = child(h)
  // No program here goes on after a wait, so this `open` must not wait.
  going(h, () => openAs(h, FIFO, Rights.READ, FdFlag.NONBLOCK), reader)
  openAs(h, FIFO, Rights.WRITE)
  h.world.by.setFlags(reader, 0, 0)
  return reader
}
/** Another process waits for all bytes of that file. */
function waitsForAll(h: Hand, other: Task): void {
  going(h, () => waits(() => lock(h, 0, Command.SET_WAIT, LockMode.WRITE, [0, 0])), other)
}
/** As when the page closes a file of its own that no process has open. */
function dropRanges({ task, world: { kernel } }: Hand, inode: number): void {
  requireRanges(kernel, task.slot, inode, 2)
  if (kernel.core) {
    if (!kernel.core.unlockRanges(task.slot, inode)) throw new Error("no unlock reply")
  } else {
    const own = comparisonKernel(kernel)
    own.update(() => addedTo(own).locks.descriptorClosed(task.slot, NONE, inode))
  }
  requireRanges(kernel, task.slot, inode, 0)
}
/** A signal waits for the caller, and the call that it makes next ends with that. */
function interrupted(h: Hand): void {
  h.world.by.setSignal(h.task, Signal.INT, SignalMode.HANDLE)
  h.world.signals.kill(h.task.pid, Signal.INT)
}

/** Opens a file for writing, and goes to `place`. */
function openAt(h: Hand, path: string, place: number, flags = 0): number {
  const fd = h.open(path, { flags, write: true })
  const at = h.world.by.seek(h.task, fd, place, Whence.SET)
  if (at !== place) throw new Error(`${path}: ${at} instead of ${place}`)
  return fd
}
/** The calls of the Rust module that a program doesn't make by itself. */
interface Halves {
  take_pages(caller: number, fd: number, place: number, bytes: number, how: number): bigint
  give_pages_back(caller: number): number
  take_to_fill(caller: number, ...filling: Filling): number
  fill(caller: number, ...filling: Filling): number
  written(caller: number, fd: number, how: number): bigint
  leave_written(caller: number, opened: bigint, whole: number, end: number): number
}
/** A row and the number of its file, a program counted from 1, and a page of it. */
type Filling = readonly [row: number, file: number, program: number, first: number]
function inRust<T>(
  { world, task }: Hand,
  act: (halves: Halves, caller: number) => T,
): T | undefined {
  const core = world.kernel.core as RustCore | undefined
  if (core) return act(core.kernel as unknown as Halves, core.caller(task.slot))
}
const TOOL = "/open/tool"
/** The first one is copied in one step, and the second one takes several. */
const IMAGE = new Image([programOf(PAGE + 1, 0), programOf(40 * PAGE, 1)])
const installs =
  (program: number) =>
  (h: Hand): void =>
    IMAGE.install(h.world, TOOL, program)
/** The Worker that is going to be lost is another one than the one that has made everything ready. */
function withImage<T>(call: (h: Hand) => T): (h: Hand) => T {
  return (h) => {
    IMAGE.giveTo(h.world)
    return call(h)
  }
}
/** One of the two calls that copy the first program into its file. */
enum CopyStep {
  Take = "take_to_fill",
  Fill = "fill",
}
const copies = (name: CopyStep, discarded = false): ((h: Hand) => void) =>
  withImage((h) => {
    const row = h.world.rowOf(h.look(TOOL))
    const rows = new PageFileRows(h.world.kernel)
    const file = rows.identityOf(row)
    const result = inRust(h, (core, caller) => core[name](caller, row, file, 1, 0))
    const taking = name === CopyStep.Take
    const held = h.head(Head.HELD + h.world.kernel.worker) !== 0
    if (result !== (taking ? IMAGE.programs[0]!.length : 0) || held !== taking)
      throw new Error(`${name} returned ${result}, pages held: ${held}`)
    if ((rows.sourceSlot(row) !== 0) !== (taking || discarded))
      throw new Error(`unexpected program contents after ${name}`)
  })

function copyArea({ world: { kernel, at } }: Hand): Uint8Array {
  const core = kernel.core as RustCore
  return areaOf(core.modules, at, kernel.worker)
}

/** Each replay makes a new Worker and clears its private area. Carry over the first call's
 * source, length and copied byte count so the second call can commit the pages. */
function copyProgram(): Stop {
  let wanted: Uint8Array
  let copied: Uint8Array
  return {
    prepare(h) {
      installs(0)(h)
      copies(CopyStep.Take)(h)
      const area = copyArea(h)
      wanted = area.slice(AREA.WANTED, AREA.CLOSED)
      copied = area.slice(AREA.COPIED, AREA.COPY_TO)
    },
    call(h) {
      const area = copyArea(h)
      area.set(wanted, AREA.WANTED)
      area.set(copied, AREA.COPIED)
      copies(CopyStep.Fill)(h)
    },
  }
}
/** Without a disk there is nothing to save, and so nothing to wait for. */
const savesOr = (h: Hand, call: () => number): unknown => (h.durable ? waits(call) : call())
/** One step looks at so many places of the maps of a file, and nearly all of these are holes. */
function fillFarApart(h: Hand, path: string): void {
  for (let i = 0; i <= STEP_LOOKS / PAGE_WORDS; i++) {
    openAt(h, path, SECOND_MAPPED + i * PAGE_WORDS * PAGE)
    fill(h, 0, 1)
    h.world.five.close(0)
  }
}
/** Makes one whose names are only on the disk, if there is one. */
function aColdDirectory(h: Hand): void {
  const { files, at } = h.world
  mkdir(h, "/open/cold")
  if (!h.durable) return
  const row = at.inode + h.world.rowOf(h.look("/open/cold")) * InodeField.WORDS
  files.w[row + InodeField.ABSENT] = 1
  files.w[row + InodeField.COUNT] = 1
}
/** It changes when somebody wakes this process. */
const wakeWord = ({ world: { kernel } }: Hand, slot: number): number => kernel.proc(slot, P.Wake)
/** One of its two threads makes the next call, in a directory whose names the page brings. */
function worksWhereNamesCome(h: Hand): void {
  mkdir(h, NAMES_COME)
  h.world.root.awaitNames(NAMES_COME)
  chdir(h, NAMES_COME)
  thread(h, true)
}
const DOOR = `${NAMES_COME}/door`
/** Where a call in a program with threads keeps its files. */
const KEPT = [P.Uses, P.UsesToo] as const
/** The page brings a link to the FIFO when a call first wants it, and the call goes on. */
function bringsDoor(h: Hand): void {
  const { files, wakes } = h.world
  files.questions.tell = (question) => {
    parking.park = () => {
      parking.park = undefined
      h.other.root.symlink(FIFO, DOOR)
      if (!h.other.files.questions.answer(question, 0)) throw new Error("nobody asks any more")
      wakes.wakeProcess(h.task.slot)
    }
  }
}
/**
 * A thread opens a FIFO by a name that the page has to bring, and then waits for the other end. By then its call has the directory in
 * which the path begins, and the FIFO. Another thread has left the directory, and a program that writes waits for room. So nobody else
 * has either file. TypeScript lets go of the directory before that wait. Answers which process writes.
 */
function opensDoor(h: Hand): number {
  const { kernel, files } = h.world
  const { slot, pid } = h.task
  makeFifo(h.world)
  worksWhereNamesCome(h)
  const works = (): void => {
    const errno = chdir(h, "/open")
    if (errno !== 0) throw new Error(`chdir: ${errno}`)
  }
  const writer = child(h)
  going(h, works, writer)
  bringsDoor(h)
  try {
    waits(() => openAs(h, "door", Rights.READ))
  } finally {
    parking.park = undefined
    files.questions.tell = undefined
  }
  going(h, works, makeTask(kernel.nextThread(slot), pid, slot))
  going(h, () => fillsDoor(h), writer)
  return writer.slot
}
/** The call keeps the last end of a pipe, and a file. */
function usesTwo(h: Hand): number {
  const { by, kernel } = h.world
  pipe(h)
  const files = [0, h.open("/etc/passwd")]
  for (const fd of files) comparisonKernel(kernel).useFile(h.task.slot, fd)
  for (const fd of files) by.close(h.task, fd)
  return NONE
}
/**
 * A call of the caller keeps two files, and nobody else has them. Notes their rows, and who waits for room in the first one. In
 * TypeScript that is nobody.
 */
function keepsTwo(h: Hand): void {
  const { kernel } = h.world
  LAST.at = kernel.core ? opensDoor(h) : usesTwo(h)
  const kept = KEPT.map((word) => kernel.proc(h.task.slot, word) - 1)
  for (const file of kept)
    if (file === NONE || kernel.fileWord(file, F.Refs) !== 1)
      throw new Error(`the call alone should keep two files, and not ${kept.join()}`)
  LAST.files = kept
}
/** Writes until there is no room. */
function fillsDoor(h: Hand): void {
  const fd = openAs(h, FIFO, Rights.WRITE)
  if (fd !== 0) throw new Error(`the FIFO has no reader: ${fd}`)
  waits(() => {
    let held = 0
    for (; held <= PIPE_BYTES; held += PAGE) {
      forgetMoved(h)
      const errno = fill(h, fd, PAGE)
      if (errno !== 0 || moved(h) !== PAGE)
        throw new Error(`behind ${held} bytes the FIFO took ${moved(h)}, with error ${errno}`)
    }
    throw new Error(`the FIFO has room for ${held} bytes, and nobody reads`)
  })
}
function letsGoOfBoth(h: Hand, inSweep = false): void {
  const { kernel, programs } = h.world
  const writer = LAST.at
  const before = writer === NONE ? 0 : wakeWord(h, writer)
  programs.releaseFiles(h.task.slot)
  if (!inSweep && writer !== NONE && wakeWord(h, writer) === before)
    throw new Error("nobody has woken the writer that waits for room")
  if (KEPT.some((word) => kernel.proc(h.task.slot, word) !== 0))
    throw new Error("the call still keeps a file")
  if (LAST.files.some((file) => kernel.fileWord(file, F.Refs) !== 0))
    throw new Error("a file is still open")
}
const OLD_NAME = "its-old-name"
function givesName(h: Hand, name: string): void {
  const length = fillText(h, name)
  const errno = write(h, 0, length)
  if (errno !== 0 || moved(h) !== length) throw new Error(`the name was not written: ${errno}`)
  const now = h.world.kernel.commands.of(h.task.slot).name
  if (now !== name) throw new Error(`the process is called "${now}" and not "${name}"`)
}
/** The caller has a name of its own, and the file open that says it. */
function isNamed(h: Hand): void {
  h.addProc()
  const opens = (): void => {
    const fd = h.open("/proc/self/comm", { write: true })
    if (fd !== 0) throw new Error(`expected the first descriptor for the name, got ${fd}`)
  }
  opens()
  givesName(h, OLD_NAME)
  if (h.world.five.close(0) !== 0) throw new Error("the name did not close")
  opens()
}
/** What the page reads of a file of `/proc`, without a program. */
function readForPage(h: Hand): void {
  const { kernel, files } = h.world
  const handle = h.row(0, F.Target)
  const core = kernel.core as RustCore | undefined
  if (core) {
    const text = core.textOf(handle)
    if (!(text instanceof Uint8Array) || text.length === 0) throw new Error(`no text: ${text}`)
    return
  }
  const into = new Uint8Array(100)
  const length = new Proc(comparisonKernel(kernel), comparisonFiles(files)).readAt(handle, into, 0)
  if (!(length > 0)) throw new Error(`no text: ${length}`)
}
/** A file of `/proc` that is the same at every try. */
function aText(h: Hand): void {
  h.addProc()
  h.open("/proc/self/status")
}
/** The same after its first bytes, so that the rest is kept. */
function startedText(h: Hand): void {
  aText(h)
  read(h, 0, 4)
}
function theLoad(h: Hand): void {
  h.addProc()
  h.open("/proc/loadavg")
}
/** The first pages of a file are in its row, and this is the first one that is on a page of the map. */
const FIRST_MAPPED = 7 * 4096
/** The first one behind a page of such pages. */
const SECOND_MAPPED = (7 + 1024) * 4096

/** The program that comes next, and the job to start it. */
const NEXT = { path: "/bin/next", args: new Uint8Array(3), name: "next" }
const START = { kind: Job.Exec, module: 0, block: 0, value: 0, bytes: 0, arena: 0, from: 0 }
/** The thread or the process that a case has made. */
const LAST: { at: number; pid: number; files: readonly number[] } = {
  at: NONE,
  pid: 0,
  files: [],
}
/** Who waited for the disk when its Worker was lost. */
let diskLoss: DiskLoss | undefined
function aChild(h: Hand): void {
  const { slot, pid } = child(h)
  LAST.at = slot
  LAST.pid = pid
}
/** Only a memory of the caller is there in these cases, and it is the first one. */
const MEMORY = 0
/** Rust says when it is done. */
function changeMemory(
  kernel: Scheduler,
  what: string,
  change: (host: HostCalls | Kernel) => boolean | void,
): void {
  const { core } = kernel
  if (core) completed(change(core), what)
  else change(comparisonKernel(kernel))
}
function expectSize(kernel: Scheduler, expected: number): void {
  const { size, counts } = kernel.memoryAt(MEMORY)
  if (size !== expected || counts !== expected)
    throw new Error(`the memory has ${size} pages and counts ${counts} instead of ${expected}`)
}
function grows({ world: { kernel } }: Hand, pages: number): void {
  const { size } = kernel.memoryAt(MEMORY)
  const host = kernel.core ?? comparisonKernel(kernel)
  completed(host.countGrowth(MEMORY, pages, GROWTH_LIMITS), "count the pages")
  expectSize(kernel, size + pages)
}
function didNotGrow({ world: { kernel } }: Hand, pages: number): void {
  const { size } = kernel.memoryAt(MEMORY)
  changeMemory(kernel, "take the pages back", (host) => host.undoGrowth(MEMORY, pages))
  expectSize(kernel, size - pages)
}
function learns({ world: { kernel } }: Hand): void {
  const { worker, words } = kernel
  const known = MEMORY_BASE + MEMORY * M.WORDS + M.Known + (worker >>> 5)
  const own = 1 << (worker & 31)
  if (words[known]! & own) throw new Error("this Worker knows the memory already")
  changeMemory(kernel, "learn the memory", (host) => host.learnMemory(MEMORY))
  if (!(words[known]! & own)) throw new Error("this Worker does not know the memory")
}
function lends({ task: { slot }, world: { kernel } }: Hand, child: number): void {
  const memory = kernel.memoryOf(slot)
  if (memory === NONE) throw new Error("there is nothing to lend")
  changeMemory(kernel, "lend the memory", (host) => host.passMemory(slot, child))
  if (kernel.memoryOf(slot) !== NONE || kernel.memoryOf(child) !== memory)
    throw new Error(`process ${child} did not get the memory`)
}
/** Room for a memory that nobody has made. */
function keepsOne({ world: { kernel }, task }: Hand): void {
  memoryCalls(kernel).expectKept(task.slot, needs({ pages: 7, most: 100, tables: 2 }), ALL_ROOM)
}
/** What is made in one step. */
const single: Readonly<Record<string, Stop>> = {
  ...SOCKET_STOPS,
  ...GATEWAY_STOPS,
  ...DISK_STOPS,
  ...LAST_CLOSES,
  ...TOLD_STOPS,
  ...OUTSIDE_STOPS,
  fork: { call: (h) => h.world.processes.fork(h.task.slot) },
  "fork with open files": {
    prepare: (h) => {
      pipe(h)
      h.open("/etc")
      h.open("/open/a")
      h.world.five.dup(0, 20, 0)
    },
    call: (h) => h.world.processes.fork(h.task.slot),
  },
  "fork into a row that was used": {
    prepare: (h) => {
      const one = child(h)
      going(
        h,
        () => {
          for (let i = 0; i < 9; i++) h.open("/etc")
        },
        one,
      )
      h.world.processes.end(one.slot, 0)
      wait(h)
    },
    call: (h) => h.world.processes.fork(h.task.slot),
  },
  "fork with limits": {
    prepare: (h) => {
      setLimits(h, CORE, [1n, 2n])
      setLimits(h, Resource.DESCRIPTORS, [3n, 4n])
    },
    call: (h) => h.world.processes.fork(h.task.slot),
  },
  "fork in an app": {
    prepare: (h) => joinApp(h),
    call: (h) => h.world.processes.fork(h.task.slot),
  },
  "fork with the last number": {
    prepare: (h) => {
      h.world.words[G.NextPid] = LAST_PID
    },
    call: (h) => h.world.processes.fork(h.task.slot),
  },
  "fork in a thread": {
    prepare: (h) => {
      LAST.at = thread(h, true)
    },
    call: (h) => h.world.processes.fork(LAST.at),
  },
  pipe: { call: (h) => pipe(h) },
  "pipe that closes at exec": { prepare: (h) => void h.open("/etc"), call: (h) => pipe(h, 1) },
  // One descriptor is free, so the second end takes back what the first has changed.
  "pipe that gets only one descriptor": {
    prepare: (h) => setProcessWord(h.world.kernel, h.task.slot, P.FileLimit, 1),
    call: (h) => pipe(h),
    quiet: true,
  },
  "write a little": { prepare: (h) => void pipe(h), call: (h) => write(h, 1, 100) },
  "write several pieces": { prepare: (h) => void pipe(h), call: (h) => write(h, 1, 100, 0, 3000) },
  "write more than the small ring holds": {
    prepare: (h) => {
      pipe(h)
      write(h, 1, 3000)
    },
    call: (h) => write(h, 1, 3000),
  },
  "write much": { prepare: (h) => void pipe(h), call: (h) => write(h, 1, 5000) },
  "write of several steps in a thread": {
    prepare: (h) => {
      pipe(h)
      thread(h, true)
    },
    call: (h) => write(h, 1, 16_384),
    several: true,
  },
  "write that has to wait": {
    prepare: (h) => {
      pipe(h)
      write(h, 1, BLOCK_BYTES)
    },
    call: (h) => waits(() => write(h, 1, 100)),
  },
  "write in a thread that has to wait": {
    prepare: (h) => {
      pipe(h)
      write(h, 1, BLOCK_BYTES)
      thread(h, true)
    },
    call: (h) => waits(() => write(h, 1, 100)),
  },
  "long write in a thread that waits for room": {
    prepare: (h) => {
      pipe(h)
      write(h, 1, BLOCK_BYTES)
      thread(h, true)
    },
    call: (h) => waits(() => write(h, 1, 20_000)),
  },
  "long write into a pipe with a block, for somebody who waits": {
    prepare: (h) => {
      pipe(h)
      write(h, 1, BLOCK_BYTES)
      read(h, 0, BLOCK_BYTES)
      going(h, () => waits(() => read(h, 0, 100)), child(h))
    },
    call: (h) => write(h, 1, 20_000),
    several: true,
    wakes: true,
  },
  "read in a thread that has to wait": {
    prepare: (h) => {
      pipe(h)
      thread(h, true)
    },
    call: (h) => waits(() => read(h, 0, 100)),
  },
  // It has asked already, and only gets on the list once more. A question is no part of the change.
  "read in a thread that waits for the disk": {
    prepare: (h) => {
      askDisk(h)
      thread(h, true)
    },
    call: (h) => waits(() => read(h, 0, 100)),
  },
  "write that an epoll of an epoll hears of": {
    prepare: (h) => {
      pipe(h)
      const watching = new Watching(h)
      const [inner, outer] = [watching.create(), watching.create()]
      watching.control(inner, Ctl.ADD, 0)
      watching.control(outer, Ctl.ADD, inner)
      going(h, () => watching.sleepOn(outer), child(h))
    },
    call: (h) => {
      eventsOf(h.world)
      write(h, 1, 100)
    },
    wakes: true,
  },
  "read that an epoll hears of": {
    prepare: (h) => {
      pipe(h)
      write(h, 1, BLOCK_BYTES)
      const watching = new Watching(h)
      // Two that want to write, so that the list has more than one.
      for (const epoll of [watching.create(), watching.create()]) {
        watching.control(epoll, Ctl.ADD, 1, Ready.Out)
        going(h, () => watching.sleepOn(epoll), child(h))
      }
    },
    call: (h) => {
      eventsOf(h.world)
      read(h, 0, 5000)
    },
    wakes: true,
  },
  "read of a timer that is due": {
    prepare: (h) => {
      const timing = new Timing(h)
      const timer = timing.create()
      going(h, () => waits(() => read(h, timer, TIMER_BYTES)), child(h))
      const watching = new Watching(h)
      watching.control(watching.create(), Ctl.ADD, timer)
      // Its period is so long that every try finds it due once.
      timing.set(timer, -1, LONG_MS)
    },
    call: (h) => {
      eventsOf(h.world)
      read(h, 0, TIMER_BYTES)
    },
    wakes: true,
  },
  "read of a timer that has to wait": {
    prepare: (h) => {
      const timing = new Timing(h)
      timing.set(timing.create(), LONG_MS)
      thread(h, true)
    },
    call: (h) => {
      eventsOf(h.world)
      waits(() => read(h, 0, TIMER_BYTES))
    },
  },
  "poll that finds something": {
    prepare: (h) => {
      pipe(h)
      write(h, 1, 100)
    },
    call: (h) => poll(h, toRead(0), toWrite(1)),
    quiet: true,
  },
  "poll that has to wait for each kind of file": {
    prepare: (h) => {
      pipe(h)
      pipe(h)
      write(h, 3, BLOCK_BYTES)
      const program = new EventProgram(h)
      program.eventfd(0)
      program.signalfd(-1, setOf(Signal.INT))
      const [timing, watching] = [new Timing(h), new Watching(h)]
      timing.set(timing.create(), LONG_MS)
      watching.control(watching.create(), Ctl.ADD, 0)
    },
    call: (h) => {
      eventsOf(h.world)
      // An `eventfd`, a `signalfd`, a `timerfd` and an epoll.
      const others = [4, 5, 6, 7].map(toRead)
      waits(() => poll(h, toRead(0), toWrite(3), ...others))
    },
  },
  "poll of a timer that is due": {
    prepare: (h) => {
      const [timing, watching] = [new Timing(h), new Watching(h)]
      const timer = timing.create()
      going(h, () => waits(() => read(h, timer, TIMER_BYTES)), child(h))
      watching.control(watching.create(), Ctl.ADD, timer)
      timing.set(timer, -1, LONG_MS)
    },
    call: (h) => {
      eventsOf(h.world)
      poll(h, toRead(0))
    },
    wakes: true,
  },
  "poll of an epoll that watches a signal": {
    prepare: (h) => {
      const { slot, pid } = h.task
      const fd = new EventProgram(h).signalfd(-1, setOf(Signal.INT))!
      const watching = new Watching(h)
      watching.control(watching.create(), Ctl.ADD, fd)
      h.world.signals.changeMask(slot, MaskChange.Block, 1 << Signal.INT)
      h.world.signals.kill(pid, Signal.INT)
    },
    call: (h) => {
      eventsOf(h.world)
      poll(h, toRead(1))
    },
  },
  "open a FIFO that nobody has, and wait": {
    prepare: (h) => makeFifo(h.world),
    call: (h) => waits(() => openAs(h, FIFO, Rights.READ)),
    several: true,
  },
  "open the other end of a FIFO": {
    prepare: (h) => {
      makeFifo(h.world)
      going(h, () => waits(() => openAs(h, FIFO, Rights.READ)), child(h))
    },
    call: (h) => openAs(h, FIFO, Rights.WRITE),
    several: true,
    wakes: true,
  },
  "open both ends of a FIFO": {
    prepare: (h) => makeFifo(h.world),
    call: (h) => openAs(h, FIFO, Rights.BOTH),
    // In Rust the descriptor comes in a second change.
    several: true,
  },
  "a handler ends an open of a FIFO that waits": {
    prepare: (h) => {
      makeFifo(h.world)
      interrupted(h)
    },
    call: (h) => {
      handles(h, Signal.INT)
      const fd = openAs(h, FIFO, Rights.READ)
      if (fd !== -EINTR) throw new Error(`the open ended with ${fd}`)
    },
    several: true,
  },
  "end of a thread that was waiting for bytes": {
    prepare: (h) => {
      going(h, () => lock(h, 0, Command.SET, LockMode.WRITE, [0, 0]), opened(h))
      LAST.at = thread(h, true)
      const { pid, home } = h.task
      const second = makeTask(LAST.at, pid, home, h.world.kernel.proc(LAST.at, P.Thread))
      going(h, () => waits(() => lock(h, 0, Command.SET_WAIT, LockMode.WRITE, [0, 1])), second)
    },
    call: (h) => h.world.processes.end(LAST.at, THREAD_OVER),
  },
  "close the last of a FIFO": {
    prepare: (h) => {
      makeFifo(h.world)
      openAs(h, FIFO, Rights.BOTH)
      write(h, 0, 5000)
    },
    call: (h) => h.world.five.close(0),
    several: true,
  },
  "close the end of a FIFO that somebody reads": {
    prepare: (h) => {
      makeFifo(h.world)
      const reader = openEnds(h)
      going(h, () => waits(() => read(h, 0, 100)), reader)
    },
    call: (h) => h.world.five.close(0),
    wakes: true,
    several: true,
  },
  "write into a FIFO": {
    prepare: (h) => {
      makeFifo(h.world)
      openAs(h, FIFO, Rights.BOTH)
    },
    call: (h) => write(h, 0, 100),
  },
  "read from a FIFO": {
    prepare: (h) => {
      makeFifo(h.world)
      openAs(h, FIFO, Rights.BOTH)
      write(h, 0, 3000)
    },
    call: (h) => read(h, 0, 100),
  },
  flock: { prepare: opened, call: (h) => flock(h, 0, Flock.EXCLUSIVE) },
  "flock that waits": {
    prepare: (h) => going(h, () => flock(h, 0, Flock.EXCLUSIVE), opened(h)),
    call: (h) => waits(() => flock(h, 0, Flock.SHARED)),
  },
  "flock that lets others in": {
    prepare: (h) => {
      const other = opened(h)
      flock(h, 0, Flock.EXCLUSIVE)
      going(h, () => waits(() => flock(h, 0, Flock.SHARED)), other)
    },
    call: (h) => flock(h, 0, Flock.SHARED),
    wakes: true,
  },
  "flock that gives up the old lock and gets no other": {
    prepare: (h) => {
      going(h, () => flock(h, 0, Flock.SHARED), opened(h))
      flock(h, 0, Flock.SHARED)
    },
    call: (h) => flock(h, 0, Flock.EXCLUSIVE | Flock.NONBLOCK),
  },
  "lock some bytes": {
    prepare: opened,
    call: (h) => lock(h, 0, Command.SET, LockMode.WRITE, [10, 20]),
  },
  "unlock the middle of some bytes": {
    prepare: (h) => {
      const other = opened(h)
      lock(h, 0, Command.SET, LockMode.WRITE, [0, 100])
      waitsForAll(h, other)
    },
    call: (h) => lock(h, 0, Command.SET, LockMode.NONE, [30, 40]),
    wakes: true,
  },
  "downgrade the open file description lock from byte one to the end": {
    prepare: (h) => {
      const other = opened(h)
      if (lock(h, 0, Command.SET_FILE, LockMode.WRITE, [1, 0]) !== 0)
        throw new Error("missing exclusive file description lock")
      going(h, () => waits(() => lock(h, 0, Command.SET_WAIT_FILE, LockMode.READ, [1, 0])), other)
    },
    call: (h) => lock(h, 0, Command.SET_FILE, LockMode.READ, [1, 0]),
    wakes: true,
  },
  "lock bytes beside and over others": {
    prepare: (h) => {
      const other = opened(h)
      for (const start of [0, 20]) lock(h, 0, Command.SET, LockMode.READ, [start, 10])
      lock(h, 0, Command.SET, LockMode.WRITE, [40, 10])
      waitsForAll(h, other)
    },
    call: (h) => lock(h, 0, Command.SET, LockMode.READ, [10, 35]),
    wakes: true,
  },
  "wait for bytes of another process": {
    prepare: (h) => going(h, () => lock(h, 0, Command.SET, LockMode.WRITE, [5, 1]), opened(h)),
    call: (h) => waits(() => lock(h, 0, Command.SET_WAIT, LockMode.READ, [0, 0])),
    several: true,
  },
  "a handler ends a wait for bytes": {
    prepare: (h) => {
      going(h, () => lock(h, 0, Command.SET, LockMode.WRITE, [5, 1]), opened(h))
      interrupted(h)
    },
    call: (h) => {
      handles(h, Signal.INT)
      const errno = lock(h, 0, Command.SET_WAIT, LockMode.READ, [0, 0])
      if (errno !== EINTR) throw new Error(`the wait ended with ${errno}`)
    },
    several: true,
  },
  "close a descriptor of a file with locks": {
    prepare: (h) => {
      const other = opened(h)
      for (const command of [Command.SET, Command.SET_FILE])
        lock(h, 0, command, LockMode.READ, [0, 10])
      lock(h, 0, Command.SET, LockMode.READ, [20, 10])
      h.world.five.dup(0, 9, 0)
      waitsForAll(h, other)
    },
    call: (h) => h.world.five.close(9),
    wakes: true,
    several: true,
  },
  "close the last descriptor of a file with locks": {
    prepare: (h) => {
      const other = opened(h)
      flock(h, 0, Flock.EXCLUSIVE)
      lock(h, 0, Command.SET, LockMode.READ, [0, 10])
      going(h, () => waits(() => flock(h, 0, Flock.EXCLUSIVE)), other)
    },
    call: (h) => h.world.five.close(0),
    wakes: true,
    several: true,
  },
  "the page drops the ranges of a file": {
    prepare: (h) => {
      replaceLocked(h)
      const other = opened(h)
      for (const start of [0, 20]) {
        const reply = lock(h, 0, Command.SET, LockMode.READ, [start, 10])
        if (reply !== 0) throw new Error(`could not lock byte ${start}: ${reply}`)
      }
      waitsForAll(h, other)
    },
    call: (h) => dropRanges(h, h.world.rowOf(h.look(LOCKED))),
    wakes: true,
  },
  "dup over the last descriptor of a file with locks": {
    prepare: (h) => {
      const other = opened(h)
      openAs(h, LOCKED, Rights.READ)
      flock(h, 0, Flock.EXCLUSIVE)
      lock(h, 1, Command.SET, LockMode.READ, [0, 10])
      going(h, () => waits(() => flock(h, 0, Flock.EXCLUSIVE)), other)
    },
    call: (h) => h.world.five.dup(1, 0, DupFlag.EXACT),
    wakes: true,
    several: true,
  },
  "write into a pipe that grows for somebody who waits": {
    prepare: (h) => {
      pipe(h)
      write(h, 1, 4000)
      const giveBack = takeBlocks(h)
      going(h, () => waits(() => write(h, 1, 500)), child(h))
      giveBack()
    },
    call: (h) => write(h, 1, 1000),
    wakes: true,
  },
  "write that takes the block of an empty pipe": {
    prepare: (h) => {
      pipe(h)
      write(h, 1, 5000)
      read(h, 0, 5000)
      pipe(h)
      takeBlocks(h)
    },
    call: (h) => write(h, 3, 5000),
  },
  "read that makes room for somebody who waits": {
    prepare: (h) => {
      pipe(h)
      write(h, 1, BLOCK_BYTES)
      going(h, () => waits(() => write(h, 1, 100)), child(h))
    },
    call: (h) => read(h, 0, 5000),
    wakes: true,
  },
  "read of several steps in a thread": {
    prepare: (h) => {
      pipe(h)
      write(h, 1, 16_384)
      thread(h, true)
    },
    call: (h) => read(h, 0, 16_384),
    several: true,
  },
  "long read that makes room for somebody who waits": {
    prepare: (h) => {
      pipe(h)
      write(h, 1, BLOCK_BYTES)
      going(h, () => waits(() => write(h, 1, 100)), child(h))
      // The kernel shows its bytes only to a program that isn't in the memory of its parent.
      setProcessWord(h.world.kernel, h.task.slot, P.Executed, 1)
    },
    call: (h) => read(h, 0, BLOCK_BYTES),
    several: true,
    wakes: true,
  },
  "read a file": { prepare: (h) => void h.open("/etc/passwd"), call: (h) => read(h, 0, 5000) },
  "read a hole": {
    prepare: (h) => {
      const fd = h.open("/open/a", { write: true })
      h.world.by.truncate(h.task, fd, 9000)
    },
    call: (h) => read(h, 0, 9000),
    several: true,
  },
  "read a file that another process has too": {
    prepare: (h) => {
      h.open("/etc/passwd")
      child(h)
    },
    call: (h) => read(h, 0, 5000),
  },
  "read a part": {
    prepare: (h) => {
      pipe(h)
      write(h, 1, 3000)
    },
    call: (h) => read(h, 0, 100),
  },
  "read everything": {
    prepare: (h) => {
      pipe(h)
      write(h, 1, 3000)
    },
    call: (h) => read(h, 0, 5000),
  },
  "read everything of a large ring": {
    prepare: (h) => {
      pipe(h)
      write(h, 1, 60_000)
    },
    call: (h) => read(h, 0, 5000, 60_000),
    several: true,
  },
  "read over the end of the ring": {
    prepare: (h) => {
      pipe(h)
      write(h, 1, 3000)
      read(h, 0, 2000)
      write(h, 1, 3000)
    },
    call: (h) => read(h, 0, 4096),
    several: true,
  },
  "write within a page of a file": {
    prepare: (h) => void openAt(h, "/open/a", 100),
    call: (h) => fill(h, 0, 200),
    inPlace: true,
  },
  "write behind the end of a file": {
    prepare: (h) => void openAt(h, "/open/a", 4096),
    call: (h) => fill(h, 0, 200),
  },
  "write over several pages of a file": {
    prepare: (h) => void openAt(h, "/home/u/file", 1000),
    call: (h) => fill(h, 0, 8192),
  },
  // On the disk's list the pages of before stay where they are, and are taken again.
  "write over what was just written": {
    prepare: (h) => {
      openAt(h, "/open/a", 0)
      fill(h, 0, 8192)
      openAt(h, "/open/a", 0)
    },
    call: (h) => fill(h, 1, 8192),
  },
  "write far behind the end of a file": {
    prepare: (h) => void openAt(h, "/open/b", FIRST_MAPPED + 5),
    call: (h) => fill(h, 0, 100),
    inPlace: true,
  },
  "write what the largest map names": {
    prepare: (h) => void openAt(h, "/open/a", SECOND_MAPPED - 50),
    call: (h) => fill(h, 0, 100),
  },
  "append to a file": {
    prepare: (h) => void h.open("/home/u/file", { write: true, appends: true }),
    call: (h) => fill(h, 0, 100),
    inPlace: true,
  },
  "write into a file in a thread": {
    prepare: (h) => {
      openAt(h, "/home/u/file", 4000)
      thread(h, true)
    },
    // TypeScript keeps the open file for the time of the call, and that is a change too.
    several: true,
    call: (h) => fill(h, 0, 5000),
  },
  "write into a new file": {
    prepare: (h) => void openAt(h, "/open/fresh", 0, Open.CREAT),
    call: (h) => fill(h, 0, 5000),
  },
  "write into a file while the disk Worker sleeps": {
    prepare: (h) => {
      const { words, at } = h.world
      openAt(h, "/open/a", 0)
      words[at.base + Head.DISK_IDLE] = DiskState.IDLE
    },
    call: (h) => fill(h, 0, 4096),
    several: true,
  },
  "empty a file with a map": {
    prepare: (h) => {
      openAt(h, "/open/a", FIRST_MAPPED - 4096)
      fill(h, 0, 8192)
      openAt(h, "/open/a", SECOND_MAPPED)
      fill(h, 1, 100)
      for (const fd of [0, 1]) h.world.five.close(fd)
    },
    // One step looks at so many pages, and the hole in this file is longer.
    several: true,
    call: (h) => h.open("/open/a", { flags: Open.TRUNC, write: true }),
  },
  "empty a file of some pages": {
    prepare: (h) => {
      openAt(h, "/open/a", FIRST_MAPPED - 4096)
      fill(h, 0, 8192)
      h.world.five.close(0)
    },
    call: (h) => h.open("/open/a", { flags: Open.TRUNC, write: true }),
  },
  "read a file in a thread": {
    prepare: (h) => {
      h.open("/home/u/file")
      thread(h, true)
    },
    several: true,
    call: (h) => read(h, 0, 5000),
  },
  "read zeros": {
    prepare: (h) => {
      h.world.root.device("/dev/zero", Device.ZERO)
      h.open("/dev/zero")
    },
    call: (h) => read(h, 0, 5000),
    quiet: true,
  },
  "read at the end": {
    prepare: (h) => {
      pipe(h)
      h.world.five.close(1)
    },
    call: (h) => read(h, 0, 100),
    quiet: true,
  },
  "read a file of /proc": { prepare: aText, call: (h) => read(h, 0, 4096) },
  "read a piece of a file of /proc": { prepare: aText, call: (h) => read(h, 0, 4) },
  "read its next piece": { prepare: startedText, call: (h) => read(h, 0, 4) },
  "read its last piece": { prepare: startedText, call: (h) => read(h, 0, 4096) },
  "read a piece of it from the start again": {
    prepare: (h) => {
      startedText(h)
      h.world.by.seek(h.task, 0, 0, Whence.SET)
    },
    call: (h) => read(h, 0, 4),
  },
  "close it before its last piece": {
    prepare: startedText,
    call: (h) => h.world.five.close(0),
    several: true,
  },
  "open a file of /proc": {
    prepare: (h) => h.addProc(),
    call: (h) => h.open("/proc/self/stat"),
  },
  "mount a volume": { call: (h) => requiredVolumes(h.world).mount("/open/d") },
  "mount /proc": {
    prepare: (h) => h.world.root.mkdir("/proc"),
    call: (h) => requiredVolumes(h.world).mount("/proc", { computed: true }),
  },
  // Its files go in changes of their own.
  "unmount a volume with files": {
    prepare: (h) => {
      requiredVolumes(h.world).mount("/open/d")
      for (const path of ["/open/d/one", "/open/d/one/two", `/open/d/${LONG}2`]) {
        if (mkdir(h, path) !== 0) throw new Error(`could not create ${path}`)
        if (h.look(path).type !== FT_DIR) throw new Error(`missing directory ${path}`)
      }
      const path = "/open/d/one/file"
      const length = 9000
      const fd = h.open(path, { flags: Open.CREAT, write: true })
      if (fd < 0) throw new Error(`could not open the mounted file: ${fd}`)
      if (fill(h, fd, length) !== 0 || moved(h) !== length)
        throw new Error("could not write the mounted file")
      if (h.world.five.close(fd) !== 0) throw new Error("could not close the mounted file")
      if (h.look(path).size !== length) throw new Error("the mounted file has the wrong size")
    },
    call: (h) => requiredVolumes(h.world).unmount("/open/d"),
    several: true,
  },
  // It also notes how long the machine has had nothing to do, and that depends on when it is tried.
  "read how long the machine runs": {
    prepare: (h) => {
      h.addProc()
      h.open("/proc/uptime")
    },
    call: (h) => read(h, 0, 4096),
    several: true,
  },
  "read the load of the machine": {
    prepare: theLoad,
    call: (h) => read(h, 0, 4096),
    several: true,
  },
  "read it for the page": {
    prepare: theLoad,
    call: readForPage,
    several: true,
  },
  "give a process a name": { prepare: isNamed, call: (h) => givesName(h, "fresh") },
  "take the name of a process away": { prepare: isNamed, call: (h) => givesName(h, "") },
  mkdir: { call: (h) => mkdir(h, "/open/more") },
  "mkdir with a long name, where others were": {
    prepare: (h) => {
      for (const path of ["/open/one", "/open/two"]) mkdir(h, path)
      for (const path of ["/open/one", "/open/two"]) rmdir(h, path)
    },
    call: (h) => mkdir(h, `/open/${LONG}2`),
  },
  mkfifo: { call: (h) => mkfifo(h, "/open/made") },
  symlink: { call: (h) => symlink(h, "a", "/open/link") },
  "symlink with a long text": { call: (h) => symlink(h, LONG.repeat(5), "/open/link") },
  link: { call: (h) => link(h, "/home/u/file", `/open/${LONG}2`) },
  "link into an empty directory": { call: (h) => link(h, "/open/a", "/open/d/a") },
  rename: { call: (h) => rename(h, "/open/a", "/open/c") },
  "rename of a directory into another": { call: (h) => rename(h, "/open/d", "/home/u/d") },
  "rename within a long path": {
    call: (h) => rename(h, `/open/${"./".repeat(99)}a`, `/home/u/${"./".repeat(99)}a`),
  },
  "rename onto another": { call: (h) => rename(h, "/home/u/file", "/open/a") },
  "rename onto one that somebody has open": {
    prepare: (h) => void h.open("/open/a"),
    call: (h) => rename(h, "/open/b", "/open/a"),
  },
  "rename onto an empty directory": { call: (h) => rename(h, "/home", "/open/d") },
  unlink: { call: (h) => unlink(h, "/home/u/file") },
  "unlink of a link": {
    prepare: (h) => void symlink(h, LONG.repeat(5), "/open/link"),
    call: (h) => unlink(h, "/open/link"),
  },
  "unlink of a long name": { call: (h) => unlink(h, `/open/${LONG}`) },
  "unlink of one of two names": {
    prepare: (h) => void link(h, "/open/a", "/open/c"),
    call: (h) => unlink(h, "/open/a"),
  },
  "unlink of a file that is open": {
    prepare: (h) => void h.open("/open/a"),
    call: (h) => unlink(h, "/open/a"),
  },
  "unlink of a file whose bytes are not here": { call: (h) => unlink(h, "/bin/tool") },
  "unlink of a file that takes several steps": {
    prepare: (h) => fillFarApart(h, "/open/a"),
    call: (h) => unlink(h, "/open/a"),
    several: true,
  },
  rmdir: { prepare: (h) => void mkdir(h, "/open/more"), call: (h) => rmdir(h, "/open/more") },
  "rmdir where somebody works": {
    prepare: (h) => {
      h.open("/open/d")
      mkdir(h, "/open/d/more")
    },
    call: (h) => rmdir(h, "/open/d/more"),
  },
  fstat: { prepare: (h) => void h.open("/open/a"), call: (h) => fstat(h, 0), quiet: true },
  "fstat of a terminal": {
    prepare: (h) => {
      if (makeForPage(h.world.kernel, h.task.slot, false) !== 0)
        throw new Error("no terminal at descriptor zero")
    },
    call: (h) => fstat(h, 0),
    quiet: true,
  },
  "fstat of a file that others have": {
    prepare: (h) => {
      h.open("/open/a")
      thread(h, true)
    },
    call: (h) => fstat(h, 0),
    quiet: true,
  },
  access: { call: (h) => access(h, "/homel/file", 0), quiet: true },
  chmod: { call: (h) => chmod(h, "/homel/file", 0o600) },
  "chmod of a directory": { call: (h) => chmod(h, "/home/u", 0o700) },
  fchmod: { prepare: (h) => void h.open("/open/a"), call: (h) => fchmod(h, 0, 0o600) },
  utimensat: { call: (h) => setTimes(h, "/homel/file") },
  futimens: { prepare: (h) => void h.open("/open/a"), call: (h) => setTimesOpen(h, 0) },
  // TypeScript stores a place and the list of who waits for the disk in no steps, so these three are quiet.
  seek: { prepare: (h) => void h.open("/open/a"), call: (h) => seek(h, 0, 700), quiet: true },
  "seek in a file that others have": {
    prepare: (h) => {
      h.open("/open/a")
      thread(h, true)
    },
    call: (h) => seek(h, 0, 700),
  },
  pread: {
    prepare: (h) => void h.open("/home/u/file"),
    call: (h) => readAt(h, 0, 1000, 5000),
    quiet: true,
  },
  // Its first step has moved the position over both. The second gives back what had no place.
  "read that finds no place for its end": {
    prepare: (h) => {
      openAt(h, "/open/a", 0)
      fill(h, 0, 2 * AREA.STAGE_BYTES)
      seek(h, 0, 0)
    },
    call: (h) => readOverList(h, 0, AREA.STAGE_BYTES),
    several: true,
  },
  // Its open file is kept from one step to the next.
  "pread of several steps in a thread": {
    prepare: (h) => {
      openAt(h, "/open/a", 0)
      fill(h, 0, 2 * AREA.STAGE_BYTES)
      thread(h, true)
    },
    call: (h) => readAt(h, 0, 5, 2 * AREA.STAGE_BYTES - 100),
    several: true,
  },
  pwrite: {
    prepare: (h) => void openAt(h, "/home/u/file", 0),
    call: (h) => fillAt(h, 0, 1000, 8192),
  },
  // First it takes pages, and then it puts them into the file.
  "long write": {
    prepare: (h) => void openAt(h, "/home/u/file", 100),
    call: (h) => fill(h, 0, LONG_WRITE),
    several: true,
  },
  "long write in a thread": {
    prepare: (h) => {
      openAt(h, "/open/a", 5000)
      thread(h, true)
    },
    call: (h) => fill(h, 0, LONG_WRITE),
    several: true,
  },
  // It begins in the first page of the map, and has one page more than it needs.
  "long write at the end of a full file": {
    prepare: (h) => {
      openAt(h, "/open/a", 0)
      resize(h, 0, FIRST_MAPPED - 100)
      h.world.five.close(0)
      h.open("/open/a", { write: true, appends: true })
    },
    call: (h) => fill(h, 0, LONG_WRITE),
    several: true,
  },
  // Its first step has moved the position over all of it. By the end something else is at the descriptor.
  "give back the position of a write that has ended early": {
    prepare: (h) => {
      openAt(h, "/open/a", 0)
      seek(h, 0, LONG_WRITE)
    },
    call: (h) =>
      inRust(h, ({ written, leave_written }, caller) => {
        const opened = written(caller, 0, 0)
        if (typeof opened !== "bigint" || opened < 0n) throw new Error(`no open file: ${opened}`)
        return leave_written(caller, opened, LONG_WRITE, 5000)
      }),
  },
  // TypeScript takes no pages before it has the bytes.
  [INTERRUPTED_WRITE]: {
    prepare: (h) => {
      const fd = openAt(h, "/open/a", 0)
      if (!h.world.kernel.core) return
      const reply = inRust(h, ({ take_pages }, caller) => take_pages(caller, fd, 0, LONG_WRITE, 0))
      if (
        typeof reply !== "bigint" ||
        answerOf(reply) !== Answer.DONE ||
        valueOf(reply) !== LONG_WRITE
      )
        throw new Error(`could not stage a long write: ${reply}`)
      if (h.head(Head.HELD + h.world.kernel.worker) === 0) throw new Error("no pages were held")
    },
    call: (h) => {
      if (!h.world.kernel.core) return
      const result = inRust(h, ({ give_pages_back }, caller) => give_pages_back(caller))
      if (result !== Answer.DONE || h.head(Head.HELD + h.world.kernel.worker) !== 0)
        throw new Error(`did not give the pages back: ${result}`)
    },
  },
  "keep a file that waits for the page": {
    prepare: installs(0),
    call: (h) => {
      const { kernel } = h.world
      const row = h.world.rowOf(h.look(TOOL))
      const core = kernel.core as RustCore
      const kept = core.keepWaiting(h.task.slot, row, standsFor(0))
      if (!Number.isInteger(kept) || kept <= 0) throw new Error(`no waiting file: ${kept}`)
      const file = kernel.file(h.task.slot, kept - 1)
      if (file < 0 || new PageFileRows(kernel).rowOf(kernel.fileWord(file, F.Target)) !== row)
        throw new Error("the descriptor does not hold the waiting file")
    },
  },
  "take pages for a program that somebody changes": {
    prepare: installs(0),
    call: copies(CopyStep.Take),
    several: true,
  },
  "copy a program into its file": copyProgram(),
  "give back the pages of a copy whose source is gone": {
    prepare: (h) => {
      installs(0)(h)
      copies(CopyStep.Take)(h)
    },
    call: copies(CopyStep.Fill, true),
  },
  "open a program of several steps to change it": {
    prepare: installs(1),
    call: withImage((h) => h.open(TOOL, { write: true })),
    several: true,
  },
  "read a program where it is": {
    prepare: (h) => {
      installs(0)(h)
      withImage(() => h.open(TOOL))(h)
    },
    call: withImage((h) => read(h, 0, 100)),
  },
  // Its open file reads the contents of the file from then on.
  "read a program that somebody has changed": {
    prepare: (h) => {
      installs(0)(h)
      withImage(() => h.open(TOOL))(h)
      h.open(TOOL, { write: true })
      fillAt(h, 1, 0, 100)
    },
    call: withImage((h) => read(h, 0, 100)),
    several: true,
  },
  "ftruncate to less": {
    prepare: (h) => void openAt(h, "/home/u/file", 0),
    call: (h) => resize(h, 0, 5000),
  },
  "ftruncate to more": {
    prepare: (h) => {
      openAt(h, "/home/u/file", 0)
      resize(h, 0, 5000)
    },
    call: (h) => resize(h, 0, 9000),
  },
  "ftruncate of a file that takes several steps, in a thread": {
    prepare: (h) => {
      fillFarApart(h, "/open/a")
      openAt(h, "/open/a", 0)
      thread(h, true)
    },
    call: (h) => resize(h, 0, 1),
    several: true,
  },
  truncate: { call: (h) => truncate(h, "/homel/file", 100) },
  "truncate of a file that takes several steps": {
    prepare: (h) => fillFarApart(h, "/open/a"),
    call: (h) => truncate(h, "/open/a", 1),
    afterStop({ kernel, tasks }) {
      endInterruptedCut(kernel, tasks[0]!.slot)
      return []
    },
    several: true,
  },
  "open that empties a file in several steps, in a thread": {
    prepare: (h) => {
      fillFarApart(h, "/open/a")
      thread(h, true)
    },
    call: (h) => h.open("/open/a", { flags: Open.TRUNC, write: true }),
    several: true,
  },
  list: { prepare: (h) => void h.open("/open"), call: (h) => list(h, 0, 4) },
  // First it asks the disk Worker, and then its thread goes onto the list.
  "fsync that has to wait": {
    prepare: (h) => void openAt(h, "/open/a", 0),
    call: (h) => savesOr(h, () => save(h, 0)),
    several: true,
    quiet: true,
  },
  "sync that has to wait": {
    call: (h) => savesOr(h, () => saveAll(h)),
    several: true,
    quiet: true,
  },
  "stat that has to wait for names": {
    prepare: aColdDirectory,
    call: (h) => savesOr(h, () => stat(h, "/open/cold/nothing")),
    several: true,
    quiet: true,
  },
  // Its thread keeps the directory where the program works.
  "stat in a thread that has to wait for names": {
    prepare: (h) => {
      aColdDirectory(h)
      thread(h, true)
    },
    call: (h) => savesOr(h, () => stat(h, "/open/cold/nothing")),
    several: true,
    quiet: true,
  },
  // It keeps the directory where it began.
  "stat that waits for a name of the page, in a thread": {
    prepare: worksWhereNamesCome,
    call: (h) => {
      h.world.files.questions.tell = () => {}
      // Each try begins the call anew. TypeScript also remembers beside the tables what a call has kept.
      h.task.uses.length = 0
      waits(() => stat(h, "coming"))
    },
    several: true,
  },
  // It keeps both directories, and lets go of them when it has the answer.
  "rename of a name that the page doesn't have, in a thread": {
    prepare: worksWhereNamesCome,
    call: (h) => rename(h, "coming", "gone"),
    several: true,
  },
  readlink: { call: (h) => readlink(h, "/l1"), quiet: true },
  "wait for one that has ended": {
    prepare: (h) => h.world.processes.end(child(h).slot, 3 << 8),
    call: (h) => wait(h),
  },
  "wait, and let it be": {
    prepare: (h) => h.world.processes.end(child(h).slot, 3 << 8),
    call: (h) => wait(h, WaitOption.EXITED, WaitOption.NOWAIT),
    quiet: true,
  },
  "wait for one that has stopped": {
    prepare: (h) => void h.world.signals.kill(child(h).pid, Signal.STOP),
    call: (h) => wait(h, WaitOption.STOPPED),
  },
  "wait in vain": { prepare: (h) => void child(h), call: (h) => wait(h), quiet: true },
  ...TERMINAL_STOPS,
  kill: { prepare: aChild, call: (h) => kill(h, LAST.pid, Signal.INT), wakes: true },
  "kill with SIGCHLD": {
    prepare: (h) => {
      aChild(h)
      h.world.by.setSignal(makeTask(LAST.at, LAST.pid), Signal.CHLD, SignalMode.HANDLE)
    },
    call: (h) => kill(h, LAST.pid, Signal.CHLD),
    wakes: true,
  },
  "kill that stops": { prepare: aChild, call: (h) => kill(h, LAST.pid, Signal.STOP), wakes: true },
  "kill that lets a program go on": {
    prepare: (h) => {
      aChild(h)
      h.world.signals.kill(LAST.pid, Signal.STOP)
    },
    call: (h) => kill(h, LAST.pid, Signal.CONT),
    wakes: true,
  },
  "kill that stops a program before the next one": {
    prepare: (h) => {
      const one = child(h)
      LAST.pid = one.pid
      goesOn(h, one)
    },
    call: (h) => kill(h, LAST.pid, Signal.STOP),
    wakes: true,
  },
  "kill of a program whose next one can't begin any more": {
    prepare: (h) => {
      const one = child(h)
      LAST.pid = one.pid
      goesOn(h, one)
    },
    call: (h) => kill(h, LAST.pid, Signal.INT),
    wakes: true,
  },
  "kill a group": {
    prepare: (h) => {
      const one = child(h)
      for (const { pid } of [one, child(h), child(h)]) setpgid(h, pid, one.pid)
      LAST.pid = one.pid
    },
    call: (h) => killGroup(h, LAST.pid, Signal.INT),
    several: true,
    wakes: true,
  },
  "handle SIGCHLD": { call: (h) => signal(h, Signal.CHLD, SignalMode.HANDLE) },
  "take the handler from a signal that waits": {
    prepare: (h) => {
      const { kernel } = h.world
      h.world.by.setSignal(h.task, Signal.INT, SignalMode.HANDLE)
      setProcessWord(kernel, h.task.slot, P.Blocked, 1 << Signal.INT)
      h.world.signals.kill(h.task.pid, Signal.INT)
      setProcessWord(kernel, h.task.slot, P.Blocked, 0)
    },
    call: (h) => leaves(() => signal(h, Signal.INT, SignalMode.DEFAULT)),
  },
  "send a thread a signal": {
    prepare: (h) => {
      LAST.at = thread(h, true)
      setProcessWord(h.world.kernel, LAST.at, P.Blocked, 1 << Signal.INT)
    },
    call: (h) => threadKill(h, 2, Signal.INT),
    wakes: true,
  },
  "the last call of a thread": {
    prepare: (h) => {
      LAST.at = thread(h, true)
    },
    call: (h) => going(h, () => threadExit(h), makeTask(LAST.at, h.task.pid, h.task.slot)),
  },
  // One is the last end of a pipe, which has to tell the other end.
  "let go of the two files of a call": {
    prepare: keepsTwo,
    call: letsGoOfBoth,
    wakes: true,
  },
  "close the program that was read": {
    prepare: (h) => runsFile(h.world, h.task.slot),
    call: (h) => h.world.programs.closeProgram(h.task.slot),
  },
  "close a file at exec": { prepare: (h) => void h.open("/etc"), call: (h) => closeAtExec(h, 0) },
  "ask in a thread whether a file closes at exec": {
    prepare: (h) => {
      h.open("/etc")
      thread(h, true)
    },
    call: (h) => closesAtExec(h, 0),
    quiet: true,
    neverStops: ONE_LOOK,
  },
  "ask in a thread whether a number without a file closes at exec": {
    prepare: (h) => void thread(h, true),
    call: (h) => closesAtExec(h, 0),
    quiet: true,
    neverStops: ONE_LOOK,
  },
  "write a file at the end from now on": {
    prepare: (h) => void h.open("/home/u/file"),
    call: (h) => setFlags(h, 0, FdFlag.APPEND),
  },
  "a pipe that never waits from now on": {
    prepare: (h) => void pipe(h),
    call: (h) => setFlags(h, 0, FdFlag.NONBLOCK),
  },
  "move a file to the number of another": {
    prepare: (h) => void [h.open("/etc"), h.open("/open/a")],
    call: (h) => renumber(h, 0, 1),
    several: true,
  },
  "close the end of a pipe that a thread waits for": {
    prepare: readsInVain,
    call: (h) => h.world.five.close(1),
    wakes: true,
    several: true,
  },
  "copy a file onto the end of a pipe that a thread waits for": {
    prepare: (h) => {
      readsInVain(h)
      h.open("/etc")
    },
    call: (h) => h.world.five.dup(2, 1, DupFlag.EXACT),
    wakes: true,
    several: true,
  },
  "copy one end of a pipe onto the other": {
    prepare: (h) => void pipe(h),
    call: (h) => h.world.five.dup(1, 0, DupFlag.EXACT),
    several: true,
  },
  "begin a program that a pipe is closed for": {
    prepare: (h) => void pipe(h, 1),
    call: (h) => h.world.programs.prepareExec(h.task.slot),
    several: true,
  },
  chdir: { call: (h) => chdir(h, "/homel") },
  "chdir out of a directory where a child works too": {
    prepare: (h) => {
      chdir(h, "/home")
      child(h)
    },
    call: (h) => chdir(h, "u"),
  },
  "chdir into /proc": { prepare: (h) => h.addProc(), call: (h) => chdir(h, "/proc/self") },
  "chdir out of /proc": {
    prepare: (h) => {
      h.addProc()
      chdir(h, "/proc/self/fd")
    },
    call: (h) => chdir(h, "/home"),
  },
  fchdir: { prepare: (h) => void h.open("/home/u"), call: (h) => fchdir(h, 0) },
  "another umask": { call: (h) => umask(h, 0o077) },
  // Of these two the TypeScript core changes nothing in the tables, or not in one step.
  "set a limit": { call: (h) => setLimits(h, CORE, [1n, 2n]), quiet: true },
  "set the limit of descriptors": {
    call: (h) => setLimits(h, Resource.DESCRIPTORS, [1n, 2n]),
    quiet: true,
  },
  "wait for a word": { call: (h) => waits(() => waitAt(h, WORD)) },
  "wait for a word until it is late": { call: (h) => waitAt(h, WORD, 0n), several: true },
  // The wait ends for a signal that the C library has put off.
  "wait for a word, and leave": {
    prepare: (h) => {
      h.world.by.setSignal(h.task, Signal.INT, SignalMode.HANDLE)
      h.world.signals.critical(h.task.slot, true)
      h.world.signals.kill(h.task.pid, Signal.INT)
    },
    call: (h) => waitAt(h, WORD),
    several: true,
  },
  "wake two of three threads": {
    prepare: (h) => {
      for (const slot of [thread(h, true), thread(h, true), thread(h, true)])
        going(h, () => waits(() => waitAt(h, WORD)), makeTask(slot, h.task.pid, h.task.slot))
    },
    call: (h) => wakeAt(h, WORD, 2),
    wakes: true,
  },
  "give a process to another Worker": {
    prepare: aChild,
    call: (h) => h.world.jobs.giveJob(LAST.at, OTHER, START),
    wakes: true,
  },
  "give a process whose program was a file to another Worker": {
    prepare: (h) => {
      aChild(h)
      runsFile(h.world, LAST.at)
    },
    call: (h) => h.world.jobs.giveJob(LAST.at, OTHER, START),
    wakes: true,
  },
  "take a process": {
    prepare: (h) => {
      aChild(h)
      h.world.jobs.begin()
      h.world.jobs.giveJob(LAST.at, WORKER, START)
    },
    call: (h) => {
      const taken = h.world.jobs.nextJob()
      if (taken !== LAST.at) throw new Error(`took job ${taken} instead of ${LAST.at}`)
    },
  },
  "finish a job": {
    prepare: (h) => {
      aChild(h)
      const bytes = 2 * BLOCK_BYTES
      const block = h.world.jobs.reserve(LAST.at, bytes)
      h.world.jobs.giveJob(LAST.at, WORKER, { ...START, block, bytes })
    },
    call: (h) => {
      const { kernel } = h.world
      const before = kernel.words[G.Blocks]!
      h.world.jobs.finishJob(LAST.at)
      if (before - kernel.words[G.Blocks]! !== 2) throw new Error("the job kept its blocks")
    },
  },
  "learn a program": { call: (h) => h.world.jobs.addModule(77, Job.Exec) },
  "reserve blocks": { call: (h) => h.world.jobs.reserve(h.task.slot, 3 * BLOCK_BYTES) },
  "give blocks back": {
    prepare: (h) => void h.world.jobs.reserve(h.task.slot, 3 * BLOCK_BYTES),
    call: (h) => h.world.jobs.releaseBlocks(0, 3 * BLOCK_BYTES),
  },
  "begin a program": {
    prepare: (h) => {
      for (const fd of [h.open("/etc"), h.open("/open/a")]) closeAtExec(h, fd)
      h.world.by.setSignal(h.task, Signal.INT, SignalMode.HANDLE)
    },
    // It may close many files, each for itself.
    several: true,
    call: (h) => h.world.programs.prepareExec(h.task.slot),
  },
  // Whoever writes something down for readers that take no lock can't take it back, in this case and in the next two: what a
  // process runs, the program of a thread, and the size of a memory.
  "begin a program in one of two threads": {
    several: true,
    prepare: (h) => {
      LAST.at = thread(h, true)
    },
    call: (h) => h.world.programs.replace(LAST.at, START, NEXT),
    wakes: true,
  },
  "another thread": {
    several: true,
    call: (h) => h.world.programs.spawnThread(h.task.slot, 0, 0),
  },
  "hold the other threads": {
    prepare: (h) => void thread(h, true),
    call: (h) => h.world.processes.holdThreads(h.task.slot),
  },
  "let the other threads go on": {
    prepare: (h) => {
      thread(h, true)
      h.world.processes.holdThreads(h.task.slot)
    },
    call: (h) => h.world.processes.releaseThreads(h.task.slot),
    wakes: true,
  },
  "forget a child": { prepare: aChild, call: (h) => h.world.processes.forgetChild(LAST.at) },
  "keep room for a memory": {
    call: ({ world: { kernel }, task }) =>
      memoryCalls(kernel).expectKept(task.slot, needs({ pages: 7, tables: 2 }), ALL_ROOM),
  },
  "keep room where there is none": {
    call: ({ world: { kernel }, task }) =>
      memoryCalls(kernel).expectKept(
        task.slot,
        needs({ pages: 7, tables: 2 }),
        {
          ...ALL_ROOM,
          all: 8,
        },
        false,
      ),
    quiet: true,
  },
  "keep a free memory": {
    prepare: (h) => {
      giveMemory(h.world.kernel, h.task.slot, 100)
      memoryCalls(h.world.kernel).releaseMemory(h.task.slot)
    },
    call: ({ world: { kernel }, task }) =>
      memoryCalls(kernel).expectKept(task.slot, needs({ useful: 1, pages: 7 }), ALL_ROOM),
  },
  "a memory that this Worker has made": {
    prepare: keepsOne,
    call: (h) => void memoryCalls(h.world.kernel).madeMemory(h.task.slot, 7),
  },
  "begin in the memory that was kept": {
    prepare: (h) => {
      keepsOne(h)
      memoryCalls(h.world.kernel).madeMemory(h.task.slot, 7)
    },
    call: (h) => void memoryCalls(h.world.kernel).useMemory(h.task.slot),
  },
  "give up what was kept": {
    prepare: keepsOne,
    call: (h) => void memoryCalls(h.world.kernel).giveUpMemory(h.task.slot),
  },
  "hand on what was kept": {
    prepare: (h) => {
      aChild(h)
      keepsOne(h)
    },
    call: (h) => void memoryCalls(h.world.kernel).passKept(h.task.slot, LAST.at),
  },
  "count a memory before it grows": {
    prepare: (h) => void giveMemory(h.world.kernel, h.task.slot, 100),
    call: (h) => grows(h, 6),
  },
  "a memory did not grow": {
    prepare: (h) => void giveMemory(h.world.kernel, h.task.slot, 100, 7),
    call: (h) => didNotGrow(h, 2),
  },
  "give a memory back": {
    prepare: (h) => void giveMemory(h.world.kernel, h.task.slot, 100),
    call: (h) => void memoryCalls(h.world.kernel).releaseMemory(h.task.slot),
  },
  "learn a memory": {
    prepare: ({ task, world: { at, kernel, tasks } }) => {
      giveMemory(newWorker(kernel.memory, at, OTHER, tasks).kernel, task.slot, 100)
    },
    call: learns,
  },
  "lend a memory to a child": {
    prepare: (h) => {
      aChild(h)
      giveMemory(h.world.kernel, h.task.slot, 100)
    },
    call: (h) => lends(h, LAST.at),
  },
  setpgid: { prepare: aChild, call: (h) => setpgid(h, LAST.pid, LAST.pid) },
  setsid: {
    prepare: aChild,
    call: (h) => going(h, () => setsid(h), makeTask(LAST.at, LAST.pid)),
  },
  ...eventStops,
  ...watchStops,
  ...HOST_STOPS,
}

/** The end of the calling process, which is alone in the lost Worker. Its parent, its children and everybody else live in the other one. */
interface End {
  prepare?(h: Hand): void | Promise<void>
  /** The Worker is lost in this call, and not in the one that ends the process. */
  call?(h: Hand): unknown
  /** Somebody else buries this Worker too, after the lost one, and its number goes to a new one. */
  readonly gone?: number
  /** Which thread leaves, or the process itself. */
  readonly slot?: (h: Hand) => number
  readonly status?: number
  /** What the call has not done when nobody stops it. */
  notDone?(h: Hand): readonly string[]
  /** What somebody else still has to get done after each stop, and what is wrong with it. */
  afterwards?(h: Hand): readonly string[]
}
const STATUS = 5 << 8
function watchesFour(h: Hand): void {
  eventsOf(h.world)
  const program = new WatchProgram(h)
  if (program.inotify() !== 0) throw new Error("inotify")
  for (const path of ["/open", "/etc", "/open/b", "/home/u/file"])
    if (program.observe(0, path, 1)! < 0) throw new Error(path)
}
/** Of a child that has `signal` still to take, in a group of its own. */
function grandchild(h: Hand, signal: Signal, hasThreads = false): number {
  const { kernel } = h.world
  const parent = child(h)
  h.world.by.setGroup(h.task, parent.pid, parent.pid)
  h.world.by.setSignal(parent, Signal.CHLD, SignalMode.HANDLE)
  // First, because a process that such a signal ends makes no child any more.
  let slot: number = NONE
  going(h, () => (slot = child(h, WORKER).slot), parent)
  setProcessWord(kernel, parent.slot, P.Blocked, -1)
  h.world.signals.kill(parent.pid, signal)
  setProcessWord(kernel, parent.slot, P.Blocked, 0)
  if (hasThreads) going(h, () => thread(h, true), parent)
  return slot
}
/** Another thread of this process has started a program, and has left. The first one has still to leave. */
function goesOn(h: Hand, task: Task): void {
  const { kernel } = h.world
  let left: number = NONE
  going(h, () => (left = thread(h, true)), task)
  h.world.programs.replace(left, START, NEXT)
  endProcess(kernel, left, 0)
}
/**
 * It has a program with two threads, a memory and the last use of a deleted file. The caller waits for its bytes. The Worker is about
 * to start another program, whose file is deleted too, and is in the middle of a long write.
 */
function hasAnother(h: Hand): void {
  const { kernel, at, tasks } = h.world
  pipe(h)
  h.open("/open/a")
  const lost = child(h, GONE)
  going(
    h,
    () => {
      h.world.processes.close(lost.slot, 0)
      h.open("/open/b", { write: true })
      locksAll(h, 0)
      h.world.five.dup(2, 9, 0)
      hasDeleted(h, "/home/u/file")
      thread(h, true)
      giveMemory(kernel, lost.slot, 100)
      child(h)
    },
    lost,
  )
  h.world.processes.close(h.task.slot, 1)
  const theirs = newWorker(kernel.memory, at, GONE, tasks)
  opensProgram(theirs, "/bin/tool", h.task)
  h.unlink("/bin/tool")
  takesPages(theirs, GONE, 3)
  going(h, () => waits(() => read(h, 0, 100)), h.task)
}
/**
 * Somebody else makes a `signalfd`, and an `epoll` that hears only of changes tells of the next signal for it. That is the second
 * process, because the first one has got the number 1 and `task.pid` doesn't know it.
 */
function hearsOfSignals(h: Hand): readonly string[] {
  const { kernel } = h.as(1).world
  // In TypeScript it has something to tell each time that somebody looks.
  if (!kernel.core) return []
  const program = new EventProgram(h)
  new HostSignals(kernel).changeMask(h.task.slot, MaskChange.Block, 1 << Signal.INT)
  const [signals, epoll] = [program.signalfd(-1, setOf(Signal.INT))!, program.epoll()!]
  const told = (): string => (program.wait(epoll, 0) === 0 ? program.told : "no answer")
  if (program.watch(epoll, signals, Ready.In | EDGE) !== 0) return ["nobody can watch the next one"]
  if (told() !== "") return ["the next one has a signal already"]
  if (kill(h, h.task.pid, Signal.INT) !== 0) return ["nobody can send a signal"]
  return told() === `${signals} in` ? [] : ["the next one doesn't hear of a signal"]
}
const ends: Readonly<Record<string, End>> = {
  ...SOCKET_ENDS,
  ...WATCH_ENDS,
  ...TOLD_ENDS,
  exit: {},
  "tell another Worker to stop, and be lost": {
    prepare: hasAnother,
    call: (h) => h.world.kernel.condemn(GONE),
    gone: GONE,
  },
  "bury another Worker, and be lost": {
    prepare: hasAnother,
    call: (h) => h.world.kernel.recover(GONE),
    gone: GONE,
  },
  "bury a Worker that was told to stop, and be lost": {
    prepare(h) {
      hasAnother(h)
      h.world.kernel.condemn(GONE)
    },
    call: (h) => h.world.kernel.recover(GONE),
    gone: GONE,
  },
  "give the number of a Worker to a new one, and be lost": {
    async prepare(h) {
      hasAnother(h)
      await h.world.kernel.recover(GONE)
    },
    call: (h) => h.world.kernel.revive(GONE),
  },
  "say that the disk Worker is gone, and be lost": {
    prepare(h) {
      askDisk(h)
      const reader = (): Task => {
        const task = makeTask(thread(h, true), h.task.pid, h.task.slot)
        readsFromDisk(h, task)
        return task
      }
      diskLoss = new DiskLoss(h, reader(), reader())
    },
    call: (h) => h.world.kernel.endDiskWaits(),
    notDone(h) {
      if (!diskLoss) throw new Error("nobody waited for the disk")
      return diskLoss.notDone(h)
    },
  },
  "copy a file onto the last end of a pipe, and be lost": {
    prepare: (h) => {
      pipe(h)
      h.open("/etc")
      const reader = child(h)
      for (const fd of [1, 2]) h.world.processes.close(reader.slot, fd)
      h.world.processes.close(h.task.slot, 0)
    },
    call: (h) => h.world.five.dup(2, 1, DupFlag.EXACT),
  },
  // Of all files with a name only a FIFO can be watched.
  "copy a file onto a FIFO that has locks and a watch, and be lost": {
    prepare: (h) => {
      makeFifo(h.world)
      h.open(FIFO, { write: true })
      h.open("/etc")
      const { kernel } = h.world
      if (kernel.core) locksAll(h, 0)
      else lockFifoInTypeScript(h.world, addedTo(comparisonKernel(kernel)).locks, 0)
      const watching = new Watching(h)
      watching.control(watching.create(), Ctl.ADD, 0)
      // It keeps the epoll, and not the file that is watched.
      h.world.processes.close(child(h).slot, 0)
    },
    call: (h) => h.world.five.dup(1, 0, DupFlag.EXACT),
  },
  "exit of the last that has a pipe": {
    prepare: (h) => {
      pipe(h)
      write(h, 1, 3000)
      pipe(h)
      write(h, 3, 60_000)
    },
  },
  "close an inotify, and be lost": {
    prepare: (h) => watchesFour(h),
    call: (h) => h.world.five.close(0),
  },
  "close an inotify beside a file without a name, and be lost": {
    prepare: (h) => {
      watchesFour(h)
      h.open("/open/a")
      h.unlink("/open/a")
    },
    call: (h) => h.world.five.close(0),
  },
  // Nobody looks for such a file behind a mark, which has to go back together with it or not at all.
  "make a signalfd, and be lost": {
    call: (h) => new EventProgram(h).signalfd(-1, setOf(Signal.INT)),
    afterwards: hearsOfSignals,
  },
  "exit of one that descriptors stand for": {
    prepare: (h) => {
      LAST.at = followed(h)
    },
    slot: () => LAST.at,
  },
  "exit with open files": {
    prepare: (h) => {
      h.open("/etc")
      h.open("/open/a")
      h.unlink("/open/a")
      h.open("/home/u/file")
      h.world.five.dup(2, 9, 0)
    },
  },
  "exit with the last use of a deleted file that takes several steps": { prepare: hasLongDeleted },
  "exit with pipes": {
    prepare: (h) => {
      pipe(h)
      write(h, 1, 3000)
      pipe(h)
      write(h, 3, 60_000)
      child(h)
      h.world.five.close(0)
      h.world.five.close(3)
    },
  },
  "exit with watched files": { prepare: (h) => void watchAll(h, 1) },
  "exit with FIFOs": {
    prepare: (h) => {
      makeFifo(h.world)
      makeFifo(h.world, "/open/other")
      const reader = openEnds(h)
      going(h, () => waits(() => read(h, 0, 100)), reader)
      openAs(h, "/open/other", Rights.BOTH)
      write(h, 1, 5000)
    },
  },
  "exit while an open of a FIFO waits": {
    prepare: (h) => {
      makeFifo(h.world)
      waits(() => openAs(h, FIFO, Rights.WRITE))
    },
  },
  "exit with locks": {
    prepare: (h) => {
      const other = opened(h)
      flock(h, 0, Flock.EXCLUSIVE)
      for (const start of [0, 20]) lock(h, 0, Command.SET, LockMode.READ, [start, 10])
      openAs(h, "/open/b", Rights.BOTH)
      lock(h, 1, Command.SET_FILE, LockMode.WRITE, [0, 0])
      waitsForAll(h, other)
    },
  },
  // Such a watch keeps no row of a file in memory.
  "exit with a watch on a file of /proc, and with a deleted file": {
    prepare: (h) => {
      h.addProc()
      h.open("/open/a")
      h.unlink("/open/a")
      eventsOf(h.world)
      const program = new WatchProgram(h)
      if (program.inotify() !== 1) throw new Error("inotify")
      // In TypeScript nobody can watch it.
      const isRust = h.world.kernel.core !== undefined
      if (isRust && program.observe(1, "/proc/self/status", 1) !== 1) throw new Error("no watch")
    },
  },
  "exit with a lock that a child has too": {
    prepare: (h) => {
      openAs(h, LOCKED, Rights.BOTH)
      flock(h, 0, Flock.EXCLUSIVE)
      lock(h, 0, Command.SET, LockMode.READ, [0, 10])
      child(h)
    },
  },
  "exit while it waits for bytes": {
    prepare: (h) => {
      going(h, () => lock(h, 0, Command.SET, LockMode.WRITE, [5, 1]), opened(h))
      waits(() => lock(h, 0, Command.SET_WAIT, LockMode.READ, [0, 0]))
    },
  },
  "exit with children": {
    prepare: (h) => {
      const [one, two] = [child(h), child(h)]
      child(h)
      h.world.processes.end(one.slot, 0)
      h.world.signals.kill(two.pid, Signal.STOP)
    },
  },
  "exit of the last that holds a group": {
    prepare: (h) => {
      const [one, two] = [child(h), child(h)]
      h.world.by.setGroup(h.task, one.pid, one.pid)
      h.world.by.setGroup(h.task, two.pid, one.pid)
      h.world.signals.kill(two.pid, Signal.STOP)
    },
  },
  "exit of the last of an app": { prepare: (h) => joinApp(h) },
  "exit while others of its app go on": {
    prepare: (h) => {
      joinApp(h)
      child(h)
    },
  },
  "exit whose parent does not ask": {
    prepare: (h) => h.world.by.setSignal(h.world.tasks[0]!, Signal.CHLD, SignalMode.IGNORE),
  },
  "exit whose parent is told": {
    prepare: (h) => h.world.by.setSignal(h.world.tasks[0]!, Signal.CHLD, SignalMode.HANDLE),
  },
  // Its parent handles SIGCHLD, and has just let in what was held back. It hasn't looked yet.
  "exit whose parent is stopped by it": {
    prepare: (h) => {
      LAST.at = grandchild(h, Signal.TSTP)
    },
    slot: () => LAST.at,
  },
  "exit whose parent is told to stop by it, and still runs": {
    prepare: (h) => {
      const { kernel } = h.world
      LAST.at = grandchild(h, Signal.TSTP)
      h.world.programs.setRunning(kernel.proc(LAST.at, P.Parent), true)
    },
    slot: () => LAST.at,
  },
  "exit whose parent is ended by it": {
    prepare: (h) => {
      LAST.at = grandchild(h, Signal.INT)
    },
    slot: () => LAST.at,
  },
  "exit whose parent with threads is ended by it": {
    prepare: (h) => {
      LAST.at = grandchild(h, Signal.INT, true)
    },
    slot: () => LAST.at,
  },
  "exit whose parent goes on with a program that is told later": {
    prepare: (h) => {
      const parent = child(h)
      going(h, () => (LAST.at = child(h, WORKER).slot), parent)
      setProcessWord(h.world.kernel, parent.slot, P.Blocked, 1 << Signal.CHLD)
      goesOn(h, parent)
    },
    slot: () => LAST.at,
  },
  "exit with all that a program needs that never starts": {
    prepare: (h) => {
      const { kernel } = h.world
      const { slot } = h.task
      giveMemory(kernel, slot, 100)
      h.world.jobs.reserve(slot, 3 * BLOCK_BYTES)
      const program = kernel.file(slot, h.open("/etc/passwd"))
      setProcessWord(kernel, slot, P.Program, program + 1)
      setProcessWord(kernel, slot, P.Fds, 0)
    },
  },
  "exit of the first process": {
    prepare: (h) => {
      child(h)
      setProcessWord(h.world.kernel, 0, P.Worker, WORKER)
    },
    slot: () => 0,
  },
  "exit of the first process while another goes on with a program": {
    prepare: (h) => {
      goesOn(h, child(h))
      setProcessWord(h.world.kernel, 0, P.Worker, WORKER)
    },
    slot: () => 0,
  },
  "exit after the first process": { prepare: (h) => void h.world.processes.end(0, 0) },
  "end of a thread that waits": {
    prepare: (h) => {
      LAST.at = thread(h, true)
      const sleeper = makeTask(LAST.at, h.task.pid, h.task.slot)
      going(h, () => waits(() => waitAt(h, WORD)), sleeper)
    },
    slot: () => LAST.at,
    status: THREAD_OVER,
  },
  "exit with threads": {
    prepare: (h) => {
      thread(h, true)
      thread(h, false)
    },
  },
  "end of the last thread": {
    prepare: (h) => {
      const at = thread(h, true)
      h.world.processes.end(h.task.slot, THREAD_OVER)
      LAST.at = at
    },
    slot: () => LAST.at,
  },
  "end of the last thread that runs in a program that has to stop": {
    prepare: (h) => {
      LAST.at = thread(h, true)
      h.world.programs.setRunning(LAST.at, true)
      h.world.signals.kill(h.task.pid, Signal.STOP)
    },
    slot: () => LAST.at,
    status: THREAD_OVER,
  },
  "end of a thread": {
    prepare: (h) => {
      LAST.at = thread(h, true)
    },
    slot: () => LAST.at,
    status: THREAD_OVER,
  },
  "end of the first thread": { prepare: (h) => void thread(h, true), status: THREAD_OVER },
  "end of a thread that sees to the alarm": {
    prepare: (h) => {
      LAST.at = thread(h, true)
      setAlarmOf(h, LAST.at)
    },
    slot: () => LAST.at,
    status: THREAD_OVER,
  },
  "end of the first thread, which sees to the alarm": {
    prepare: (h) => {
      thread(h, true)
      setAlarmOf(h, h.task.slot)
    },
    status: THREAD_OVER,
  },
  "leave with a signal whose handler has not begun": {
    prepare: (h) => {
      h.world.by.setSignal(h.task, Signal.INT, SignalMode.HANDLE)
      h.world.signals.kill(h.task.pid, Signal.INT)
      h.world.signals.claimSignal(h.task.slot)
      goesOn(h, h.task)
    },
  },
  "leave for a program that doesn't get an open file": {
    prepare: (h) => {
      closeAtExec(h, h.open("/open/a"))
      goesOn(h, h.task)
    },
  },
  // It leads a session and blocks SIGHUP, so that signal waits for the program that it goes on with.
  "leave for a program that doesn't get the master of its terminal": {
    prepare: (h) => {
      setProcessWord(h.world.kernel, h.task.slot, P.Blocked, 1 << Signal.HUP)
      setsid(h)
      terminal(h, 0)
      closeAtExec(h, MASTER)
      goesOn(h, h.task)
    },
  },
  ...TERMINAL_ENDS,
}

/** The names of all cases. `packages/waffle/tests/kernel/core/listed.ts` compares them with what the module offers. */
export const STOPPED: readonly string[] = Object.keys(single).concat(Object.keys(ends))

/**
 * Neither how often somebody was woken counts, nor what is noted about the lost Worker, nor how often its number was given away,
 * nor when a process was last handed over. Of a wait that has moved away, nobody asks the row.
 */
function comparable(live: Tables): Tables {
  const copy = copyOf(live)
  const { kernel: words, at } = copy
  for (let slot = 0; slot < at.processes; slot++)
    for (const word of [P.Wake, P.TtyUntil, P.TtyUntil + 1, P.TtyCall])
      words[PROC_BASE + slot * P.WORDS + word] = 0
  for (let worker = 0; worker < MAX_WORKERS; worker++)
    for (const field of [W.Wake, W.Woken, W.Woken + 1])
      words[WORKER_BASE + worker * W.WORDS + field] = 0
  for (let number = 0; number < MAX_WORKERS; number++)
    copy.store[Head.RETIRED + number]! &= IS_RETIRED
  words.fill(0, QUEUE_BASE, QUEUE_BASE + at.processes)
  for (const word of [
    G.OverWake,
    G.ScreenWake,
    G.Demand,
    G.Deaths,
    G.LocksRecovered,
    G.UpdatesUndone,
    G.WordsUndone,
  ])
    words[word] = 0
  words[NETWORK_BASE + Network.Listeners] = 0
  dropOldNotes(words, at.processes)
  dropNotedEnds(words, at.processes)
  return copy
}
/**
 * What `recover` makes of a stop at any step is what it makes of the tables before the call, or after it. In Rust the parent hears
 * how the program was going to end.
 */
async function tryEnd(
  name: string,
  { prepare, call, gone, slot = (h) => h.task.slot, status = STATUS, notDone, afterwards }: End,
  fate: Fate,
): Promise<{ steps: number; bad: string[]; each: string }> {
  clock.now = 1_700_000_000_000
  const hand = new Hand(false)
  const {
    kernel,
    kernel: { memory },
    at,
    tasks,
  } = hand.world
  hand.world.programs.beFirst(0)
  for (const { slot } of tasks) setProcessWord(kernel, slot, P.Worker, OTHER)
  const me = child(hand, WORKER)
  tasks.push(me)
  hand.world.seat.proc = me
  await prepare?.(hand)
  const leaving = slot(hand)
  if (leaving === NONE) throw new Error(`${name}: nobody is there to leave`)
  const pid = kernel.proc(kernel.proc(leaving, P.Home), P.Pid)
  const live = tablesOf(hand.world)
  const before = copyOf(live)
  const judge = newWorker(memory, at, OTHER, tasks)
  eventsOf(judge)
  let left = Infinity
  const relic = copyOf(before)
  let isLeft = false
  const step = (): void => {
    if (left-- > 0) return
    if (!isLeft) copyInto(relic, live)
    isLeft = true
    throw new Stopped()
  }
  const run = async (steps: number): Promise<boolean> => {
    restore(live, before)
    left = Infinity
    isLeft = false
    const doomed = newWorker(memory, at, WORKER, tasks, step)
    eventsOf(doomed)
    left = steps
    try {
      if (call) await call(as(hand.with(doomed), me))
      else endProcess(doomed.kernel, leaving, status)
      return false
    } catch (error) {
      if (!(error instanceof Stopped) || !isLeft) throw error
      if (fate === Fate.GOES_ON) {
        left = Infinity
        abandonCall(doomed)
      } else copyInto(live, relic)
      return true
    }
  }
  const lost = async (): Promise<Tables> => {
    await judge.kernel.recover(WORKER)
    if (gone !== undefined) await judge.kernel.recover(gone)
    if (gone !== undefined) await judge.kernel.revive(gone)
    // Once the first process has ended, the page ends whoever hasn't been told, again and again. From the second time on nothing changes.
    const times = live.kernel[G.Over] === 0 ? 0 : 2
    for (let time = 0; time < times; time++) judge.processes.endEverybody()
    return comparable(live)
  }
  restore(live, before)
  const old = await lost()
  const killed = kernel.core ? [old, withOwnEnd(old, pid, status)] : [old]
  const bad: string[] = []
  if (await run(Infinity)) bad.push(`${name}: stopped too early`)
  for (const text of notDone?.(hand.with(judge)) ?? []) bad.push(`${name}: ${text}`)
  const done = await lost()
  const count = { old: 0, done: 0 }
  let steps = 0
  for (; bad.length === 0 && (await run(steps)); steps++) {
    const say = (text: string): void => void bad.push(`${name}, stopped at step ${steps}: ${text}`)
    if (fate === Fate.GOES_ON && kernel.mutex.holder !== 0) say("nobody else gets the lock")
    const now = await lost()
    for (const text of broken(judge).concat(auditAdded(judge.kernel))) say(text)
    const isOld = killed.some((state) => differences(now, state, true).length === 0)
    const notDone = differences(now, done, true)
    if (isOld) count.old++
    if (notDone.length === 0) count.done++
    else if (!isOld)
      for (const text of differences(now, killed.at(-1)!, true).concat("or", notDone)) say(text)
    if (kernel.proc(me.slot, P.State) === ProcState.Running) say("it still runs")
    for (const text of afterwards?.(hand.with(judge)) ?? []) say(text)
  }
  if (steps === 0 && bad.length === 0) bad.push(`${name}: there was nothing to stop at`)
  return {
    steps,
    bad,
    each: `${steps} steps, ${count.old} as if it had been killed, ${count.done} as if it had ended before`,
  }
}

/** TypeScript keeps the open file of a thread's call in a change of its own, before the one that moves it or puts the thread on the list. */
const KEEPS_FIRST = [
  "write in a thread that has to wait",
  "long write in a thread that waits for room",
  "read in a thread that has to wait",
  "read in a thread that waits for the disk",
  "read of a timer that has to wait",
  "read an eventfd in a thread that has to wait",
  "read what has changed in a thread that has to wait",
  "read no bytes in a thread that has to wait",
  "seek in a file that others have",
  "fstat of a file that others have",
].concat(SOCKETS_KEEP_FIRST)
/** Whoever watches a file hears of a read in a change of its own. */
const TELLS_APART = [
  "read a file that is watched",
  "read a file that is watched at a place",
  "tell of a change in the next block",
]
/** An event that TypeScript has told is a change of its own. */
const TELLS_ONE_BY_ONE = [
  "epoll tells of all kinds of files",
  "epoll tells of changes",
  "epoll tells once",
  "epoll that has to wait",
]

/** It frees what nobody names any more in a change of its own, after the one that takes the name away. */
const FREES_LATER = [
  "rename onto another",
  "rename onto an empty directory",
  "unlink",
  "unlink of a link",
  "unlink of a long name",
  "unlink of a file whose bytes are not here",
  "rmdir",
  "rmdir where somebody works",
  "move a file to the number of another",
  "rename a file that is watched onto another one",
  "unlink a file that is watched",
  "unlink the only file that is watched",
  "rmdir of a directory that is watched",
]
/** It sets the soft limit and then the hard one, without the lock. */
const SETS_BOTH = ["set the limit of descriptors"]
/** It gives the child what it asks for in a change after the one that makes it. */
const SPAWNS_FIRST = [
  "spawn a child with a session",
  "spawn a child with a group, a mask and no handlers",
]
/** TypeScript opens a file for a call that names it, in a change of its own. */
const OPENS_FIRST = [
  "utimensat",
  "truncate",
  "set the times of a file that is watched",
  "cut a file that is watched",
]
/** It takes the output for the page, and then hangs up or lets somebody else print. */
const TAKES_OUTPUT_FIRST = [
  "the page takes the last output, and hangs up",
  "the page takes a part of the last output",
]
const IN_TWO_CHANGES = new Set(
  KEEPS_FIRST.concat(
    TELLS_APART,
    TELLS_ONE_BY_ONE,
    FREES_LATER,
    SETS_BOTH,
    SPAWNS_FIRST,
    OPENS_FIRST,
    TAKES_OUTPUT_FIRST,
  ),
)
/** TypeScript stores where a list goes on in no step, and of a file of `/proc` nothing but the position. */
const READS_PROC = [
  "read a file of /proc",
  "read a piece of a file of /proc",
  "read its next piece",
  "read its last piece",
  "read a piece of it from the start again",
  "read how long the machine runs",
  "read the load of the machine",
  "read it for the page",
]
const IN_NO_STEP = new Set(READS_PROC.concat("list", INTERRUPTED_WRITE, SOCKETS_ONLY_IN_RUST))
/**
 * In TypeScript the page makes several calls for it, or these calls are none of their own, and the disk Worker changes the tables in no
 * steps.
 */
const ONLY_IN_RUST = new Set([
  ...Object.keys(DISK_STOPS),
  "take the name of a process away",
  "keep a file that waits for the page",
  "the page's process begins in the root directory",
  "take pages for a program that somebody changes",
  "copy a program into its file",
  "give back the pages of a copy whose source is gone",
  "open a program of several steps to change it",
  "read a program where it is",
  "read a program that somebody has changed",
  "give back the position of a write that has ended early",
])

/** What the kernel does after a Worker that is lost, and has no name for outside of it. */
interface Finishing {
  finishClosed(): void
}
/** After the undo comes what a Worker does whose neighbour is lost. In TypeScript it closes the files that were closed halfway. */
const undo = repair.with
repair.with = (judge, gone) => {
  undo(judge, gone)
  eventsOf(judge)
  if (!judge.kernel.core) finishClosed(judge)
  takeBlockBack(judge)
}
/** How the kernel names a Worker that has a block, behind the processes and the pipes. */
const LENT_TO_WORKER = 1 + MOST_PROCS + MOST_PIPES + WORKER
/** A long write can end between its steps, with a block that is lent to its Worker. That comes back when the Worker or its program ends. */
function takeBlockBack({ kernel }: World): void {
  const { words } = kernel
  const at = words.subarray(BLOCK_BASE, BLOCK_BASE + MOST_BLOCKS).indexOf(LENT_TO_WORKER)
  if (at < 0) return
  words[BLOCK_BASE + at] = 0
  words[G.Blocks]!--
}

/**
 * TypeScript takes an open file from its last holder before it forgets the watches, one after the other. When the program breaks
 * down between two of them, the file stays until a Worker is lost. In Rust it keeps its holder until they are gone.
 */
const CLOSES_LATER = new Set([
  "dup onto the last of an eventfd that two epolls watch",
  "close an eventfd that two epolls watch",
  "close an inotify with watches and news",
  "close an epoll that watches all kinds of files",
  "close a socket that is watched, while somebody has a lock on a file",
  "close a FIFO that is watched from both ends",
])
function finishClosed({ kernel }: World): void {
  const own = comparisonKernel(kernel)
  own.update(() => (own as unknown as Finishing).finishClosed())
}

/** Every `of`-th case, or the one that is named. */
export async function stopped(
  share: number,
  of: number,
  only = "",
  fate: Fate = Fate.ENDS,
): Promise<PartResult> {
  let total = 0
  const said: string[] = []
  const bad: string[] = []
  if (only && !STOPPED.includes(only)) throw new Error(`no case is called "${only}"`)
  const isMine = (name: string, i: number): boolean => (only ? name === only : i % of === share)
  const isInRust = new Hand(false).world.kernel.core !== undefined
  const isCalled = (name: string): boolean => isInRust || !ONLY_IN_RUST.has(name)
  for (const name of Object.keys(single).filter(isMine).filter(isCalled)) {
    const stop = single[name]!
    const several = stop.several ?? (!isInRust && IN_TWO_CHANGES.has(name))
    const quiet = stop.quiet ?? (!isInRust && IN_NO_STEP.has(name))
    const finishInTypeScript = CLOSES_LATER.has(name) ? finishClosed : undefined
    const finish = isInRust ? takeBlockBack : finishInTypeScript
    // The disk Worker has nothing to do without a disk.
    for (const durable of stop.worker === DISK_OWNER ? [true] : [false, true]) {
      const tried = tryAll(name, { ...stop, several, quiet, finish }, durable, fate, (world) =>
        auditEpolls(world.kernel).concat(auditWatches(world.kernel), auditAdded(world.kernel)),
      )
      said.push(
        `${name}${durable ? " (on disk)" : ""}: ${tried.steps} steps, ${tried.old} old, ${tried.done} done`,
      )
      total += tried.steps
      bad.push(...tried.bad)
    }
  }
  for (const name of Object.keys(ends).filter(isMine)) {
    const tried = await tryEnd(name, ends[name]!, fate)
    said.push(`${name}: ${tried.each}`)
    total += tried.steps
    bad.push(...tried.bad)
  }
  return { text: `stopped ${total} times\n${said.join("\n")}`, bad }
}

/**
 * The same calls and those on files, in a Worker that goes on. Another Worker gets the lock at once, and whoever a finished change
 * was going to wake is woken.
 */
export async function cutOff(share: number, of: number, only = ""): Promise<PartResult> {
  const isMine = (name: string, i: number): boolean => (only ? name === only : i % of === share)
  const files = stopEverywhere(STOPS.filter(isMine), Fate.GOES_ON)
  const text = `cut off ${files.steps} times in calls on files`
  if (STOPS.includes(only)) return { text, bad: files.bad }
  const others = await stopped(share, of, only, Fate.GOES_ON)
  return { text: `${text}\n${others.text}`, bad: files.bad.concat(others.bad) }
}
