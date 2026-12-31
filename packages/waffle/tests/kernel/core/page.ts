/**
 * What the page asks the core in Rust, for a process of its own: answers checked against programs and table rows, the page stopped at every
 * step and somebody else goes on, the same with the page itself going on, and calls that would have to wait. In a process of its
 * own: `LAB_CORE=rust-checked bun packages/waffle/tests/kernel/core/page.ts [CASE...]`.
 */
import { makeTask, type Task } from "../../../kernel/worker/task/task.ts"
import { still } from "./still-clock.ts"
import { LOCKED, replaceLocked, requireRanges } from "./locked-file.ts"
import { sharedNow } from "../../../store/clock.ts"
import { Hand } from "../../../../../lab/combined/core/cases.ts"
import { Fate, isWake, type Stop, tryAll } from "../../../../../lab/combined/core/stops.ts"
import { BLOCK } from "../../../kernel/abi/calls.ts"
import { Open } from "../../../kernel/abi/wire.ts"
import { Memfd } from "../../../kernel/tables/regions.ts"
import { AREA } from "../../../kernel/core/area.ts"
import type { RustCore } from "../../../kernel/core/core.ts"
import { ActsAs } from "../../../kernel/core/shared-numbers.ts"
import {
  AS_ITSELF,
  BYTES_AT_ONCE,
  FROM_ROOT,
  PAGE_ITSELF,
  type PageCalls,
  PageCore,
} from "../../../kernel/core/page.ts"
import { FilesInRust } from "../../../kernel/core/files-in-rust.ts"
import { PageFilesInRust } from "../../../kernel/core/page-files-in-rust.ts"
import { EventsInRust } from "../../../kernel/core/events-in-rust.ts"
import { areaOf } from "../../../kernel/core/tables.ts"
import { WatchesInRust } from "../../../kernel/core/watches-in-rust.ts"
import { SocketsInRust } from "../../../kernel/core/sockets-in-rust.ts"
import { socketRows } from "../../../kernel/sockets/listening.ts"
import { LocksInRust } from "../../../kernel/core/locks-in-rust.ts"
import type { Root, Unmounted } from "../../../kernel/core/mounts-in-rust.ts"
import { QuestionsInRust } from "../../../kernel/core/questions-in-rust.ts"
import { CONSOLE_TERMINAL } from "../../../kernel/devices/number.ts"
import { TerminalsInRust } from "../../../kernel/core/terminals-in-rust.ts"
import { FOLLOW, STAT_BYTES } from "../../../kernel/abi/file-calls.ts"
import { STATFS_BYTES } from "../../../kernel/abi/room.ts"
import { Ready } from "../../../kernel/tables/process.ts"
import {
  BLOCK_BYTES,
  FD_CLOEXEC,
  Kept,
  Access,
  Errno,
  F,
  FILE_BASE,
  G,
  I as Pipe,
  MAX_TERMINALS,
  NONE,
  P,
  PAGE_OWNER,
  PIPE_BASE,
  PIPE_BUF,
  T,
} from "../../../kernel/tables/layout.ts"
import { FIRST_PROCESS_LOAD } from "../../../kernel/tables/memory.ts"
import { PtyFlag } from "../../../kernel/tables/termios.ts"
import {
  COLD_MAP,
  Head,
  InodeField,
  LoadField,
  LoadState,
  ROOM_TRIES,
} from "../../../kernel/tables/store.ts"
import { Ctl, EpollBit, Flag } from "../../../kernel/tables/events.ts"
import { INOTIFY_BASE, Inotify } from "../../../kernel/tables/rows.ts"
import { ALL_CHANGES, Bit, InotifyState } from "../../../kernel/tables/watches.ts"
import {
  PendingQuestions as Questions,
  type Question,
} from "../../../kernel/worker/task/questions.ts"
import { Steps } from "../../../kernel/page/own/files/steps.ts"
import { LastCalls } from "../../../kernel/page/own/last-calls.ts"
import { pageFiles } from "../../../kernel/page/page-files.ts"
import { LockErrno, LockKind, LockMode, NO_END } from "../../../kernel/tables/file-locks.ts"
import {
  Errno as StoreErrno,
  FileType,
  newStat,
  OpenFlag,
  type Stat,
} from "../../../kernel/tables/files.ts"
import { LockKeeper } from "../lock-keeper.ts"
import { copyOf, differences, nextDifference, restore, tablesOf } from "../compared-tables.ts"
import { type Answer, Ended, Program } from "../compare/program.ts"
import { ownFacts, storedFacts, storedFile, theirFacts } from "./page-facts.ts"
import { FileRows } from "./file-rows.ts"
import {
  answering,
  AT_CWD,
  broken,
  LONG,
  newWorker,
  OTHER,
  stopClock,
  USERS,
  type World,
  worldOn,
} from "../world.ts"
import { works } from "./event-stops.ts"
import "./eventful.ts"
import { NearDisk } from "../late/near-disk.ts"
import { TimedCore } from "./checked.ts"
import { coreFile } from "./files.ts"
import { type Case, type Findings, runCases } from "./findings.ts"
import { allocationCases } from "./page-allocation.ts"
import { PAGE_PIPE_CASES } from "./page-pipes.ts"
import {
  LOCAL,
  PAGE_SOCKET_CASES,
  PAGE_SOCKET_STOPS,
  SERVICE,
  isSame,
  signalsOf,
  wokenBy,
} from "./page-sockets.ts"
import { OwnPage } from "./own-page.ts"
import { coreOf, fail, pageBeside, pageProcess } from "./page-world.ts"
import { asText } from "./proc-scene.ts"
import {
  makeFarApart,
  mkdir,
  rename as renames,
  truncate,
  unlink,
  wait,
  write as writes,
} from "./programs.ts"
import { childOf } from "./relatives.ts"
import { chooseCore, memories } from "./version.ts"
import { isOpen, terminalWord } from "./page-terminals.ts"
import { afterDrain, checkTerminal, freshTerminal } from "./terminal-rows.ts"
import { createHost, endProcess, setProcessWord, tryCreateHost } from "../processes.ts"
import { auditEpolls } from "../audit/epolls.ts"
import { auditWatches } from "../audit/watches.ts"

/** More calls of a program that the page can make. */
interface Calls extends PageCalls {
  readonly runtime_fs: PageCalls["runtime_fs"] & {
    fd_add_seals(fd: number, seals: number): number
  }
  readonly runtime_proc: PageCalls["runtime_proc"] & {
    pipe2(out: number, flags: number): number
  }
  readonly wasi_snapshot_preview1: PageCalls["wasi_snapshot_preview1"] & {
    fd_allocate(fd: number, offset: bigint, length: bigint): number
    fd_write(fd: number, pieces: number, count: number, out: number): number
  }
}
interface Undoing {
  undo_open(caller: number, fd: number): number
}
const [RIGHT_READ, RIGHT_WRITE] = [0x2n, 0x40n]
const MODE = 0o644
/** The number of the first terminal that somebody makes. */
const FIRST = 0
const [ROWS, COLUMNS] = [24, 80] as const
/** Where the list of a `read` or `write` is, behind the count or descriptor that a call answers. */
const LIST = 16

/** The page of a world, with one process. */
class Page {
  readonly core: PageCore
  readonly files: PageFilesInRust
  readonly sockets: SocketsInRust
  readonly terminals: TerminalsInRust
  readonly locks: LocksInRust
  constructor(
    readonly world: World,
    readonly slot: number,
  ) {
    this.core = coreOf(world)
    this.files = new PageFilesInRust(this.core, slot)
    this.sockets = new SocketsInRust(this.core, slot, socketRows(world.kernel.words))
    this.terminals = new TerminalsInRust(this.core)
    this.locks = new LocksInRust(this.core)
  }
  get events(): EventsInRust {
    return new EventsInRust(this.core, this.slot)
  }
  /** With the descriptor of a watcher that the process has already. */
  watches(fd?: number): WatchesInRust {
    return new WatchesInRust(this.core, this.slot, fd)
  }
  /** What a call has put out, or an errno below zero. `undefined` when the page can't make it now. */
  private ask(call: (calls: Calls) => number): number | undefined {
    const errno = this.core.make(this.slot, call as (calls: PageCalls) => number)
    if (errno === undefined || errno === BLOCK) return errno
    return errno === 0 ? this.core.view.getInt32(this.core.answer, true) : -errno
  }
  private make(call: (calls: Calls) => number): number {
    const answer = this.ask(call)
    if (answer === undefined) throw new Error("no answer")
    return answer
  }
  allocate(fd: number, offset: number, length: number): number | undefined {
    return this.core.make(this.slot, (calls) =>
      (calls as Calls).wasi_snapshot_preview1.fd_allocate(fd, BigInt(offset), BigInt(length)),
    )
  }
  makeMemfd(): number {
    const { core } = this
    const bytes = core.putPath("file for the page")
    return this.make(({ runtime_fs }) =>
      runtime_fs.memfd_create(core.path, bytes, Memfd.ALLOW_SEALING, core.answer),
    )
  }
  open(path: string, flags = 0, writes = false): number {
    const { core } = this
    const bytes = core.putPath(path)
    const rights = writes ? RIGHT_READ | RIGHT_WRITE : RIGHT_READ
    return this.make(({ runtime_fs }) =>
      runtime_fs.path_open_mode(
        FROM_ROOT,
        FOLLOW,
        core.path,
        bytes,
        flags,
        rights,
        0n,
        0,
        MODE,
        core.answer,
      ),
    )
  }
  rename(path: string, other: string): number | undefined {
    const { core, slot } = this
    const [bytes, otherBytes] = [core.putPath(path), core.putPath(other, core.otherPath)]
    return core.make(slot, (calls) =>
      (calls as Calls).wasi_snapshot_preview1.path_rename(
        FROM_ROOT,
        core.path,
        bytes,
        FROM_ROOT,
        core.otherPath,
        otherBytes,
      ),
    )
  }
  close(fd: number): number {
    const { core, slot } = this
    const errno = core.make(slot, (calls) => (calls as Calls).wasi_snapshot_preview1.fd_close(fd))
    if (errno === undefined) throw new Error("missing page descriptor close reply")
    return -errno
  }
  pipe(flags = 0): number {
    return this.make(({ runtime_proc }) => runtime_proc.pipe2(this.core.answer, flags))
  }
  /** Makes a list of one piece, and answers where it is. */
  private list(bytes: number): number {
    const { view, answer, data } = this.core
    view.setUint32(answer + LIST, data, true)
    view.setUint32(answer + LIST + 4, bytes, true)
    return answer + LIST
  }
  read(fd: number, bytes: number = BYTES_AT_ONCE): number {
    const { answer } = this.core
    const list = this.list(bytes)
    return this.make(({ wasi_snapshot_preview1: wasi }) => wasi.fd_read(fd, list, 1, answer))
  }
  write(fd: number, bytes: number, value = 7): number {
    const { answer, data } = this.core
    this.core.bytes.fill(value, data, data + bytes)
    const list = this.list(bytes)
    return this.make(({ wasi_snapshot_preview1: wasi }) => wasi.fd_write(fd, list, 1, answer))
  }
  makeTerminal(isUnseen = false): number | undefined {
    return this.terminals.make(ROWS, COLUMNS, USERS[1]!.uid, isUnseen)
  }
  openTerminal(): number | undefined {
    return this.terminals.open(this.slot, FIRST)
  }
  type(keys: string): number {
    return this.terminals.type(FIRST, new TextEncoder().encode(keys))
  }
  /** What there is to see, up to so many bytes. */
  look(bytes: number = BYTES_AT_ONCE): string {
    const into = new Uint8Array(bytes)
    return new TextDecoder().decode(into.subarray(0, this.terminals.look(FIRST, into)))
  }
  /** What there was to see at the end, in the pieces in which it came. Then the terminal is hung up. */
  drain(): readonly string[] {
    const pieces: Uint8Array<ArrayBuffer>[] = []
    this.terminals.drain(this.slot, FIRST, pieces, () => {})
    return pieces.map((piece) => new TextDecoder().decode(piece))
  }
  /** The file with the locks. */
  closeLocked(): number | undefined {
    return this.make(({ wasi_snapshot_preview1: wasi }) => wasi.fd_close(0))
  }
  flock(mode: LockMode, mayWait = false): number {
    const request = { kind: LockKind.FLOCK, mode, start: 0, end: NO_END }
    return this.locks.change(this.slot, 0, request, mayWait)
  }
  lock(mode: LockMode, [start, end]: Range, mayWait = false): number {
    const request = { kind: LockKind.PROCESS, mode, start, end }
    return this.locks.change(this.slot, 0, request, mayWait)
  }
  /** The bare calls for volumes, without anything that the page says beside them. */
  get volumes() {
    const { core } = this
    return {
      mount: (path: string, mode: number, pages: number) =>
        core.ask((rust) => rust.mount(path, mode, pages)),
      unmount: (path: string) => core.ask((rust) => rust.unmount(path)),
      sweep: () => core.ask((rust) => rust.sweep()),
    }
  }
  /** The bytes of the last `read`. */
  got(bytes: number): Uint8Array {
    const { data } = this.core
    return this.core.bytes.slice(data, data + bytes)
  }
}
/** The page's objects on the tables of `world`. `step` runs at every step of what they do. */
const pageOf = (world: World, slot: number, step?: () => void): Page =>
  new Page(pageBeside(world, step), slot)

type Range = readonly [start: number, end: number]
const ALL_BYTES = [0, NO_END] as const
/** The first descriptor of a process is this file, so that it can have locks there. */
function openLocked(page: Page): void {
  const fd = page.open(LOCKED, 0, true)
  if (fd !== 0) throw new Error(`expected the first descriptor for the lock, got ${fd}`)
}
function lockTwoRanges(page: Page): void {
  openLocked(page)
  for (const start of [0, 20]) {
    const reply = page.lock(LockMode.READ, [start, start + 9])
    if (reply !== 0) throw new Error(`could not lock byte ${start}: ${reply}`)
  }
}
/** A process of another Worker, which has that file open and wants locks there too. */
class Rival {
  private readonly slot: number
  private readonly fd: number
  private readonly locks: LocksInRust
  constructor(h: Hand) {
    const { kernel } = h.other
    this.slot = createHost(kernel, OTHER)
    const task = makeTask(this.slot, kernel.proc(this.slot, P.Pid), this.slot)
    const fd = h.other.by.open(task, AT_CWD, LOCKED, true, 0, Access.Read | Access.Write, 0, 0)
    if (fd !== 0) throw new Error(`the rival can't open the file: ${fd}`)
    this.fd = fd
    this.locks = new LocksInRust(coreOf(h.other))
  }
  lock(kind: LockKind, mode: LockMode, [start, end]: Range, mayWait = false): number {
    return this.locks.change(this.slot, this.fd, { kind, mode, start, end }, mayWait)
  }
  takeAll(kind: LockKind): void {
    const result = this.lock(kind, LockMode.WRITE, ALL_BYTES)
    if (result !== 0) throw new Error(`the rival could not lock the file: ${result}`)
  }
  waitForAll(): void {
    if (this.lock(LockKind.PROCESS, LockMode.WRITE, ALL_BYTES, true) !== BLOCK)
      throw new Error("the rival did not wait")
  }
}

const NAMED_PIPE = "/open/fifo"
/** The page brings the names in this directory. */
const BROUGHT = "/open/net"
const WANTED = `${BROUGHT}/wanted`
const FEW_QUESTIONS = 5
const LONGEST = `/${"d/".repeat(2047)}`
const TOO_LONG = `${LONGEST.slice(0, 4095)}d`
const PATHS: readonly string[] = [
  "/",
  "/tmp",
  "//etc/./passwd",
  "/etc/../etc/passwd/",
  "/etc/passwd",
  "/etc/shadow",
  "/etc/none",
  "/etc/none/x",
  "/etc/passwd/x",
  "/home/u",
  "/home/u/",
  "/home/u/file",
  "/home/u/ro",
  "/home/u/group",
  "/home/u/pub/deep/er",
  "/home/v",
  "/home/v/secret",
  "/homel/file",
  "/homel",
  "/homel/",
  "/up/secret",
  "/l1",
  "/l2",
  "/loop1",
  "/loop1/x",
  "/nowhere",
  "/chain10",
  "/chain44",
  "/search/known",
  "/search/none",
  "/list/seen",
  `/open/${LONG}`,
  `/open/${LONG}2`,
  "/open/new",
  "/open/slash",
  "/open/self",
  NAMED_PIPE,
  "/bin/tool",
  "/dev/null",
  "/dev/tty",
  `/${"x".repeat(255)}`,
  `/${"x".repeat(256)}`,
  "/open/ä",
  "/open/🙂",
  LONGEST.slice(0, 63),
  LONGEST.slice(0, 64),
  LONGEST.slice(0, 65),
  LONGEST.slice(0, 4095),
  TOO_LONG,
  `/home/u/${"./".repeat(100)}file`,
]
/** Everything that the page calls here, with the process in the last row that was made for it. */
let slot = 0
const makeSlot = (h: Hand): void => void (slot = pageProcess(h.world))
const onPage =
  (act: (page: Page) => unknown) =>
  (h: Hand): unknown =>
    act(new Page(h.world, slot))
/** What `prepare` does goes over another set of the page's objects, which is not stopped. */
const before =
  (act: (page: Page, h: Hand) => unknown) =>
  (h: Hand): void => {
    makeSlot(h)
    act(pageOf(h.world, slot), h)
  }
/** Where volumes are mounted, and what the page has read or been asked last. */
const PLACE = "/open/d"
let handle = 0
/** The first process has the file too, because each open file belongs to somebody in the tables. */
const openIn = (h: Hand, path: string): number => h.row(h.open(path), F.Target)
let question: Question | undefined
const mounted = (h: Hand): void => {
  makeSlot(h)
  h.world.root.mount(PLACE)
}
/** A process looks for a name that only the page can bring. */
function looksFor({ world }: Hand, who: Task): Answer {
  const { seat } = world
  const { proc } = seat
  try {
    // Another program each time: one that calls again has jumped out of the call in which it waited.
    return new Program(world, false)
      .as(who)
      .call("path_filestat_ext", AT_CWD, FOLLOW, WANTED, STAT_BYTES)
  } finally {
    seat.proc = proc
  }
}
/** The same for the first time, so the process waits. Answers what it wants to know. */
function asks(h: Hand, who = h.task): Question {
  const { files, root } = h.world
  root.awaitNames(BROUGHT)
  let asked: Question | undefined
  files.questions.tell = (question) => void (asked = question)
  const answer = looksFor(h, who)
  files.questions.tell = undefined
  if (answer !== Ended.WAITS || !asked) throw new Error(`nobody asked: ${answer}`)
  return asked
}
/** The first descriptors of a page that has made a pipe and then an `epoll`. */
const [READ, WRITE, EPOLL] = [0, 1, 2] as const
function pipeAndEpoll(page: Page, ...watched: readonly number[]): void {
  page.pipe()
  works(page.events.epoll())
  for (const fd of watched) works(page.events.control(EPOLL, Ctl.ADD, fd, Ready.In | Ready.Out))
}
function wouldWait(answer: number | undefined): void {
  if (answer !== BLOCK) throw new Error(`it didn't have to wait: ${answer}`)
}
/** The first descriptor of the page hears of all that happens to these. */
function watching(page: Page, ...paths: readonly string[]): WatchesInRust {
  const watches = page.watches()
  works(watches.open())
  for (const path of paths) works(watches.add(path, ALL_CHANGES))
  return watches
}
const ofSockets = Object.entries(PAGE_SOCKET_STOPS).map(
  ([name, { prepare, call, several = false }]) => {
    const stop: Stop = {
      several,
      prepare: before(({ sockets }, h) => prepare(sockets, h)),
      call: (h) => call(new Page(h.world, slot).sockets, h),
    }
    return [name, stop] as const
  },
)
/** The page has one, and a descriptor for the side of programs. */
function withTerminal(page: Page): void {
  page.makeTerminal()
  page.openTerminal()
}
const stops: Readonly<Record<string, Stop>> = {
  ...Object.fromEntries(ofSockets),
  "name a socket after a file": {
    prepare: before((page) => page.sockets.open(LOCAL, true)),
    call: (h) => {
      const beside = { acts: ActsAs.Itself, from: h.world.rowOf("/open") }
      const { core } = new Page(h.world, slot)
      works(core.make(slot, (_, rust) => rust.bindToFile(slot, 0, SERVICE).answer, beside))
    },
  },
  stat: {
    prepare: makeSlot,
    call: onPage((page) => page.files.stat("/homel/file", true, newStat())),
    quiet: true,
  },
  "learn all about a path": {
    prepare: makeSlot,
    call: onPage((page) => page.files.look("/homel/file")),
    quiet: true,
  },
  open: { prepare: makeSlot, call: onPage((page) => page.open("/etc/passwd")) },
  "make a file": {
    prepare: makeSlot,
    call: onPage((page) => page.open("/open/fresh", Open.CREAT, true)),
  },
  read: {
    prepare: before((page) => page.open("/etc/passwd")),
    call: onPage((page) => page.read(0)),
  },
  close: {
    prepare: before((page) => page.open("/etc/passwd")),
    call: onPage((page) => page.close(0)),
  },
  "write, read and cut a file": {
    prepare: makeSlot,
    call: onPage(({ files }) => {
      const flags = OpenFlag.CREAT | OpenFlag.READ | OpenFlag.WRITE
      const handle = files.open("/open/much", flags, MODE, { acts: ActsAs.Itself })!
      files.write(handle, new Uint8Array(3 * BYTES_AT_ONCE).fill(7), 0)
      files.read(handle, new Uint8Array(BYTES_AT_ONCE), 100)
      files.truncate(handle, 1)
      files.close(handle)
    }),
    several: true,
  },
  rename: { prepare: makeSlot, call: onPage((page) => page.rename("/open/a", "/open/c")) },
  pipe: { prepare: makeSlot, call: onPage((page) => page.pipe()) },
  "write into a pipe": {
    prepare: before((page) => page.pipe()),
    call: onPage((page) => page.write(1, 100)),
  },
  "read from a pipe": {
    prepare: before((page) => {
      page.pipe()
      page.write(1, 100)
    }),
    call: onPage((page) => page.read(0)),
  },
  "make an epoll": { prepare: makeSlot, call: onPage((page) => works(page.events.epoll())) },
  "watch a pipe": {
    prepare: before((page) => pipeAndEpoll(page)),
    call: onPage(({ events }) => works(events.control(EPOLL, Ctl.ADD, READ, Ready.In))),
  },
  "take what an epoll has": {
    prepare: before((page) => {
      pipeAndEpoll(page, READ, WRITE)
      page.write(WRITE, 100)
    }),
    call: onPage(({ events }) => works(events.wait(EPOLL, 8, () => {}))),
  },
  "wait for an epoll that has nothing": {
    prepare: before((page) => pipeAndEpoll(page, READ)),
    call: onPage(({ events }) => wouldWait(events.wait(EPOLL, 8, () => {}))),
  },
  "wait for the end of a pipe": {
    prepare: before((page) => page.pipe()),
    call: onPage(({ events }) => wouldWait(events.hasEnded(WRITE, false))),
  },
  // The descriptor first, and then that it is the page's.
  "make a watcher": {
    prepare: makeSlot,
    call: onPage((page) => works(page.watches().open())),
    several: true,
  },
  "watch a file": {
    prepare: before((page) => watching(page)),
    call: onPage((page) => works(page.watches(0).add("/open/b", ALL_CHANGES))),
  },
  "watch a file no more": {
    // With news already, so that this end of a watch wakes nobody.
    prepare: before((page) => {
      watching(page, "/open", "/open/a")
      works(page.rename("/open/b", "/open/c"))
    }),
    call: onPage((page) => works(page.watches(0).remove(2))),
  },
  "take what has changed": {
    prepare: before((page) => {
      watching(page, "/open", "/open/a")
      works(page.rename("/open/a", "/open/c"))
    }),
    call: onPage((page) => works(page.watches(0).take(new Uint8Array(BYTES_AT_ONCE)))),
  },
  mount: {
    prepare: makeSlot,
    call: onPage((page) => works(page.volumes.mount(PLACE, 0o755, 10))),
  },
  unmount: { prepare: mounted, call: onPage((page) => works(page.volumes.unmount(PLACE))) },
  "free what was in a volume": {
    prepare: (h) => {
      mounted(h)
      h.world.root.mkdir(`${PLACE}/one/two`)
      works(new Page(h.world, slot).volumes.unmount(PLACE))
    },
    call: onPage((page) => works(page.volumes.sweep())),
    several: true,
  },
  // It counts how many are busy now and then.
  "read a file of /proc": {
    prepare: (h) => {
      makeSlot(h)
      h.addProc()
      handle = openIn(h, "/proc/loadavg")
    },
    call: onPage((page) => page.files.textOf(handle)),
    several: true,
  },
  // First the answer, then a wake.
  "answer a question": {
    prepare: (h) => {
      makeSlot(h)
      question = asks(h)
    },
    call: onPage((page) => {
      if (!new QuestionsInRust(page.core).answer(question!, -Errno.NOENT))
        throw new Error("nobody heard the answer")
    }),
    several: true,
  },
  "make a terminal": { prepare: makeSlot, call: onPage((page) => page.makeTerminal()) },
  "reuse a terminal before the last lock holder has served its close": {
    prepare: before((page, h) => {
      for (let i = 0; i < MAX_TERMINALS; i++) works(page.makeTerminal())
      const lock = new LockKeeper(h.world.kernel, OTHER)
      lock.take()
      try {
        page.terminals.askEnd(FIRST)
      } finally {
        lock.drop()
      }
    }),
    call: onPage((page) => works(page.makeTerminal())),
    // A stop after the close can leave a free slot before the new terminal claims it.
    several: true,
  },
  "make a terminal that nobody sees": {
    prepare: makeSlot,
    call: onPage((page) => page.makeTerminal(true)),
  },
  "open a terminal": {
    prepare: before((page) => page.makeTerminal()),
    call: onPage((page) => page.openTerminal()),
  },
  "type a line": {
    prepare: before(withTerminal),
    call: onPage((page) => page.type("hello\r")),
    several: true,
  },
  "look at output": {
    prepare: before((page) => {
      withTerminal(page)
      page.write(0, 100)
    }),
    call: onPage((page) => page.look()),
    several: true,
  },
  "ask for another size": {
    prepare: before(withTerminal),
    call: onPage((page) => page.terminals.askSize(FIRST, ROWS + 1, COLUMNS)),
    several: true,
  },
  "leave a terminal": {
    prepare: before(withTerminal),
    call: onPage((page) => page.terminals.askEnd(FIRST)),
    several: true,
  },
  "take the rest of a terminal, and hang up": {
    prepare: before((page) => {
      withTerminal(page)
      for (const bytes of [BYTES_AT_ONCE, 100]) page.write(0, bytes)
    }),
    call: onPage((page) => page.drain()),
    several: true,
    wakes: true,
  },
  flock: { prepare: before(openLocked), call: onPage((page) => page.flock(LockMode.WRITE)) },
  "flock that has to wait": {
    prepare: (h) => {
      new Rival(h).takeAll(LockKind.FLOCK)
      before(openLocked)(h)
    },
    call: onPage((page) => page.flock(LockMode.WRITE, true)),
  },
  "give up a wait for a lock": {
    prepare: (h) => {
      new Rival(h).takeAll(LockKind.PROCESS)
      before((page) => {
        openLocked(page)
        if (page.lock(LockMode.WRITE, [5, 9], true) !== BLOCK)
          throw new Error("the page did not wait")
      })(h)
    },
    call: onPage((page) => page.locks.giveUp(slot)),
  },
  "lock bytes in the middle of others": {
    prepare: before((page) => {
      openLocked(page)
      if (page.lock(LockMode.READ, [0, 99]) !== 0) throw new Error("missing initial range")
    }),
    call: onPage((page) => page.lock(LockMode.WRITE, [30, 39])),
  },
  "drop the ranges of a file": {
    prepare: (h) => {
      replaceLocked(h)
      before(lockTwoRanges)(h)
      new Rival(h).waitForAll()
    },
    call: (h) => {
      const row = h.world.rowOf(h.look(LOCKED))
      requireRanges(h.world.kernel, slot, row, 2)
      onPage((page) => page.locks.unlockRanges(slot, row))(h)
      requireRanges(h.world.kernel, slot, row, 0)
    },
    wakes: true,
  },
  "close a file with locks": {
    prepare: (h) => {
      before((page) => {
        openLocked(page)
        if (page.flock(LockMode.WRITE) !== 0) throw new Error("no lock on the file")
        if (page.lock(LockMode.READ, [0, 9]) !== 0) throw new Error("no range on the file")
      })(h)
      new Rival(h).waitForAll()
    },
    call: onPage((page) => page.closeLocked()),
    wakes: true,
    several: true,
  },
}

/** These stop a call in the middle, which only the build for tests can. */
const NEEDS_STEPS = new Set([
  "a page memfd interrupted at each store",
  "another one goes on where the page stopped",
  "the page goes on where its call was cut off",
  "a write that finds the lock taken after a part says how much went in",
  "a write whose descriptor goes after a part says how much went in",
  "a page that finds the lock taken after it has made its watcher goes on with that one",
])

/** The exception of a full stack, or whatever else ends a call of the page and leaves the page alive. */
class Cut extends Error {}
/** Cuts a call at every step. Then everything is right at once, and the same page makes its next one. */
function goOnAfterEach(
  equal: (what: string, got: unknown, want: unknown) => void,
  { prepare, call, several = false, wakes = false }: Stop,
): number {
  const h = new Hand(false)
  prepare?.(h)
  const live = tablesOf(h.world)
  const old = copyOf(live)
  let left = Infinity
  const page = pageOf(h.world, slot, () => {
    if (left-- <= 0) {
      left = Infinity
      throw new Cut("cut")
    }
  })
  const hand = h.with(page.world)
  call(hand)
  const done = copyOf(live)
  for (let steps = 0; ; steps++) {
    restore(live, old)
    left = steps
    try {
      call(hand)
      return steps
    } catch (error) {
      if (!(error instanceof Cut)) throw error
    }
    left = Infinity
    equal(`the lock after step ${steps}`, h.world.words[h.world.at.base + Head.LOCK], 0)
    equal(`the tables after step ${steps}`, broken(h.world).slice(0, 3).join("; "), "")
    // How much was ever taken back is counted, and stays.
    live.kernel[G.WordsUndone] = old.kernel[G.WordsUndone]!
    const [notOld, notDone] = [old, done].map((tables) => {
      const changes = differences(live, tables, true).filter((text) => !wakes || !isWake(text))
      // This private table has no counterpart in the other core. A stopped
      // Rust edit must restore it together with the pages it described.
      const { losses, stays } = live.at
      const word = nextDifference(live.store, tables.store, losses, stays)
      if (word < stays) changes.push(`backing losses at inode ${word - losses}`)
      return changes
    })
    const isWhole = several || notOld!.length === 0 || notDone!.length === 0
    if (!isWhole)
      equal(`the change after step ${steps}`, notOld!.concat("or", notDone!).join("; "), "")
    // Of a process that has no such descriptor, so it only needs the lock.
    equal(`the next call after step ${steps}`, page.close(50), -Errno.BADF)
  }
}

/** Where `statfs` puts how many pages are free, in bytes. */
const STATFS_FREE = 16
/** A call of the page needs less than that from the disk. */
const MOST_ANSWERS = 20

/** The page on a system whose files are on a disk that has forgotten all names, and what a look at one of them needs. */
class ColdPage {
  readonly h: Hand
  readonly other: World
  readonly near: NearDisk
  /** On the way of the look: directories of which nobody knows the names. Others stay known, because a program is in them. */
  readonly forgotten: number
  readonly page: Page
  private readonly state: number
  private readonly program: Program
  constructor(most?: number) {
    const disks: NearDisk[] = []
    const world = worldOn(
      (memory, at) =>
        void disks.push(new NearDisk(memory, at, false, undefined, most, most !== undefined)),
    )
    this.near = disks[0]!
    this.h = new Hand(false).with(world)
    this.other = newWorker(world.kernel.memory, world.at, OTHER, world.tasks)
    this.page = pageOf(world, pageProcess(world))
    this.program = new Program(world, false)
    const row = FIRST_PROCESS_LOAD + this.page.slot
    this.state = Head.LOADS + row * LoadField.WORDS + LoadField.STATE
    const { at, store } = world
    const rows = ["/", "/home", "/home/u", "/home/u/pub"].map(
      (path) => at.inode + world.rowOf(path) * InodeField.WORDS,
    )
    this.near.forget()
    // Whatever is below the first one is gone with its names.
    const first = rows.findIndex((row) => store[row + InodeField.ABSENT] !== 0)
    this.forgotten = first < 0 ? 0 : rows.length - first
  }
  look(): number | undefined {
    return this.step(() => this.page.files.stat("/home/u/pub/deep", true, newStat()))
  }
  /** What the page makes again until none of its calls has to wait, as `PageFiles.patient` does. */
  step<T>(work: () => T): T {
    const result = work()
    if (result !== BLOCK) this.page.files.over()
    return result
  }
  /** The same, when the disk brings whatever it needs. */
  brought<T>(work: () => T): T {
    for (let answers = 0; answers < MOST_ANSWERS; answers++) {
      const result = this.step(work)
      if (result !== BLOCK) return result
      this.near.disk.serveLoads()
    }
    throw new Error("The disk has brought all of it, and the page still waits.")
  }
  /** A new file that the page may write to. */
  makes(name: string): number {
    const { files } = this.page
    const flags = OpenFlag.CREAT | OpenFlag.WRITE
    const handle = this.brought(() => files.open(name, flags, MODE, { acts: ActsAs.Itself }))
    if (handle === undefined || handle < 0) throw new Error(`Could not make ${name}: ${handle}`)
    return handle
  }
  get words(): Int32Array {
    return this.h.world.store
  }
  get question(): number {
    return this.words[this.state]!
  }
  /** How many pages more all files may have, as `statfs` tells a program. */
  get room(): number {
    const { program } = this
    const errno = program.call("path_statfs", AT_CWD, FOLLOW, "/", STATFS_BYTES)
    if (errno !== 0) throw new Error(`the room is not known: ${errno}`)
    const view = new DataView(program.memory.buffer, program.out, STATFS_BYTES)
    return Number(view.getBigUint64(STATFS_FREE, true))
  }
  /** The disk has no room for more, until it is asked to save again. */
  fillUp(): void {
    const { words } = this
    this.near.disk.commit()
    words[Head.FULL] = Errno.NOSPC
    words[Head.FULL_AT] = words[Head.CHANGES]! - 1
  }
  /** What the disk says about it, without bringing anything. */
  answer(errno: number): void {
    const { words } = this
    words[this.state - LoadField.STATE + LoadField.ERRNO] = errno
    words[this.state] = LoadState.DONE
  }
  /** What it says about a save, when nothing comes free and all stays on the lists of what it lacks. */
  answerSave(errno: number): void {
    const { words } = this
    words[Head.SYNC_ERRNO] = -errno
    words[Head.SYNC_DONE] = words[Head.SYNC_WANT]!
  }
}

/** The name of the error with which this ends, if it does. */
function thrownBy(call: () => unknown): string | undefined {
  try {
    call()
    return undefined
  } catch (error) {
    return (error as Error).constructor.name
  }
}
/** What the error says with which this ends. */
function messageOf(call: () => unknown): string | undefined {
  try {
    call()
    return undefined
  } catch (error) {
    return (error as Error).message
  }
}
/** What a call says that the page may not make with the lock in its hands. */
const HAS_LOCK = "the page has the lock already, so it can't make a call"
/** The tables without the lock, in whose word somebody may have said that they want it. */
function unlocked(world: World): ReturnType<typeof copyOf> {
  const tables = copyOf(tablesOf(world))
  tables.store[Head.LOCK] = 0
  return tables
}
/** How many processes there are. */
const processesOf = ({ kernel, at }: World): number =>
  Array.from({ length: at.processes }, (_, slot) => kernel.proc(slot, P.State)).filter(
    (state) => state !== 0,
  ).length

/** All that has changed for a watcher, in hexadecimal digits. */
function newsOf(take: (into: Uint8Array) => number | undefined): string {
  const room = new Uint8Array(BYTES_AT_ONCE)
  let news = ""
  for (let count = take(room); count !== 0; count = take(room)) {
    works(count)
    news += Buffer.from(room.subarray(0, count)).toString("hex")
  }
  return news
}
/** Another Worker changes something. Whoever has had the lock looks after the terminals when it gives that back. */
const looksAfter = ({ other, task }: Hand): void =>
  works(other.by.mkdir(task, AT_CWD, "/open/any", 0o755))
/** What is watched, by one watcher after the other. Some of it can't be. */
const WATCHED: readonly (readonly [path: string, mask: number])[] = [
  ["/open", ALL_CHANGES | Bit.RECURSIVE | Bit.MASK_ADD],
  ["/open/a", ALL_CHANGES | Bit.MASK_ADD],
  ["//open/./a", ALL_CHANGES],
  ["open/b", ALL_CHANGES],
  ["/open/b", ALL_CHANGES | Bit.ONLYDIR],
  ["/etc/shadow", ALL_CHANGES],
  ["/l1", ALL_CHANGES | Bit.DONT_FOLLOW],
  ["/", ALL_CHANGES],
  ["", ALL_CHANGES],
  ["/etc/none", ALL_CHANGES],
  ["/etc/passwd/x", ALL_CHANGES],
  ["/loop1", ALL_CHANGES],
  [LONGEST.slice(0, 4095), ALL_CHANGES],
]
/** How many bytes of all Workers still say whom to wake. There are none once the lock is free. */
function wakesLeft({ kernel, at }: World): number {
  const tables = memories.get(kernel.memory)!
  const marksOf = (worker: number): Uint8Array =>
    areaOf(tables, at, worker).subarray(AREA.WAKES, AREA.POSITION)
  const workers = Array.from({ length: tables.workers }, (_, worker) => worker)
  const marks = workers.concat(PAGE_OWNER).map(marksOf)
  return marks.flatMap((bytes) => Array.from(bytes)).filter((byte) => byte !== 0).length
}
/** A watcher of the page and one of a program, on the same tables. */
class TwoWatchers {
  readonly h = new Hand(false)
  readonly inRust: WatchesInRust
  readonly number: number
  /** Of the program, for its own watcher. */
  private readonly fd: number
  constructor(private readonly f: Findings) {
    const { h } = this
    this.inRust = pageOf(h.world, pageProcess(h.world)).watches()
    this.number = this.inRust.open()
    this.fd = this.calls("inotify_init1", Flag.NONBLOCK)
    works(this.number, this.fd)
  }
  private calls(name: string, ...given: readonly (number | string)[]): number {
    const { world, task } = this.h
    return world.by.call(task, name, ...given)
  }
  add(path: string, mask: number): void {
    // The page's paths begin at the root.
    const whole = path === "" || path.startsWith("/") ? path : `/${path}`
    const want = this.calls("inotify_add_watch", this.fd, whole, mask)
    this.f.equal(`watch "${path.slice(0, 40)}"`, this.inRust.add(path, mask), want)
  }
  remove(number: number): void {
    const want = this.calls("inotify_rm_watch", this.fd, number)
    this.f.equal(`watch ${number} no more`, this.inRust.remove(number), want)
  }
  /** Both have heard the same, and of something. */
  compare(what: string): void {
    const { h, f } = this
    const reads = (into: Uint8Array): number => {
      const count = h.world.by.read(h.task, this.fd, into)
      return count === -Errno.AGAIN ? 0 : count
    }
    const got = newsOf((into) => this.inRust.take(into))
    const want = newsOf(reads)
    f.isTrue(`${what}: nobody heard of it`, want.length > 0)
    f.equal(what, got, want)
  }
  /** How often the page was woken for the one in Rust. */
  get wakes(): number {
    return this.h.world.words[INOTIFY_BASE + this.number * Inotify.WORDS + Inotify.PageWake]!
  }
  isWhole(): void {
    this.f.isWhole(this.h)
    this.f.equal("the watches", auditWatches(this.h.world.kernel).join("; "), "")
    this.f.equal("what still says whom to wake", wakesLeft(this.h.world), 0)
  }
}

const PAGE = 4096
/** For all files of a system that saves nothing. */
const FEW_PAGES = 100
/** So long the page tries nothing when its core or its process could not be made for the first time. */
const PAUSE_MS = 1000
const [NAME, OF_SYSTEM] = ["/open/a", "/etc/shadow"]
const LINK = "/open/link"
/** One of `USERS`, who may change what is in `/open`. */
const STRANGER = 3
/** How the page opens a file to empty it. */
const EMPTIES = OpenFlag.WRITE | OpenFlag.TRUNC
/** In the place of what the page does in TypeScript. */
const onlyInRust = (): never => {
  throw new Error("this page has the core in Rust")
}

/** The page is about to empty a file, as root. A program puts a link to a file of the system in the place of that one. */
class Swapped {
  readonly h = new Hand(false)
  readonly page = pageOf(this.h.world, PAGE_ITSELF)
  readonly steps = new Steps(
    pageFiles(this.h.world.kernel.memory, this.h.world.at, new LastCalls(0), this.page.files),
  )
  swaps = 0
  private readonly ofSystem = this.h.world.root.read(OF_SYSTEM)
  private readonly links: number
  constructor(private readonly f: Findings) {
    const { h } = this
    // The page has its process by now.
    f.equal("the size before", this.sizeSeen, PAGE)
    h.as(STRANGER)
    works(h.other.by.symlink(h.task, OF_SYSTEM, AT_CWD, LINK))
    this.links = h.look(LINK, { nofollow: true }).ino
  }
  /** As the page sees it. */
  get sizeSeen(): number {
    const stat = newStat()
    works(this.page.files.stat(NAME, true, stat))
    return stat.size
  }
  /** In one change, so the name always leads somewhere. */
  readonly swap = (): void => {
    const { h } = this
    this.swaps++
    this.f.equal("the rename", h.other.by.rename(h.task, AT_CWD, LINK, AT_CWD, NAME), 0)
  }
  /** That the link is where the file was, and that nothing behind it has changed. */
  isUnharmed(): void {
    const { f, h, ofSystem } = this
    const { root } = h.world
    f.equal("swaps", this.swaps, 1)
    f.equal("what has the name", h.look(NAME, { nofollow: true }).ino, this.links)
    f.equal("where it leads", root.readlink(NAME), OF_SYSTEM)
    f.equal(`bytes in ${OF_SYSTEM}`, ofSystem.length, 10)
    f.equal(`what is in ${OF_SYSTEM}`, root.read(OF_SYSTEM).join(), ofSystem.join())
    f.isWhole(h)
  }
}

/** The volumes of the page, as it mounts them for its caller. Each step is made again until it need not wait. */
class OwnVolumes {
  private readonly own: OwnPage
  constructor(world: World) {
    this.own = new OwnPage(world)
  }
  /** The number of the volume, or a negative errno. */
  async mount(name: string): Promise<number> {
    const { files, rust } = this.own
    const mounted = await rust.mounts.mount(files, name, { pages: FEW_PAGES })
    return "errno" in mounted ? mounted.errno : mounted.volume
  }
  async unmount(name: string): Promise<number> {
    const { files, rust } = this.own
    const root = await this.rootAt(name)
    if (typeof root === "number") return root
    const { errno } = await rust.mounts.unmount(files, root.row)
    await rust.mounts.free(files)
    return errno
  }
  rootAt(name: string): Promise<Root | number> {
    const { files, rust } = this.own
    return rust.mounts.rootAt(files, name)
  }
  /** It is over when this returns, whatever the promise waits for: it is tried once, and the files stay. */
  unmountAtOnce({ row }: Root): Promise<Unmounted> {
    return this.own.rust.mounts.unmount({ patient: async (work) => work() }, row)
  }
}
/** Writes into the page's empty pipe until it has to wait, and answers how many bytes went in. */
function fillUp(page: Page): number {
  let full = 0
  while (full <= BLOCK_BYTES) {
    const count = page.write(WRITE, PIPE_BUF, OLD)
    if (count === BLOCK) return full
    if (count !== PIPE_BUF) throw new Error(`a write into a pipe with room: ${count}`)
    full += count
  }
  throw new Error(`the pipe has more than its room: ${full}`)
}
/** All bytes that the first descriptor of the page still has. The first read without any has to answer `end`. */
function restOf(f: Findings, page: Page, end: number): Uint8Array {
  const pieces: Uint8Array[] = []
  let count = page.read(READ)
  for (; count > 0; count = page.read(READ)) pieces.push(page.got(count))
  f.equal("the read after the last bytes", count, end)
  return Buffer.concat(pieces)
}
/** So many bytes that were in a pipe before, and so many of the last write. */
const twoParts = (first: number, second: number): Uint8Array =>
  new Uint8Array(first + second).fill(OLD, 0, first).fill(NEW, first)
const [OLD, NEW] = [7, 8] as const

const withMemfd = before((page) => works(page.makeMemfd()))
const memoryStops: Readonly<Record<string, Stop>> = {
  "create a memfd": { prepare: makeSlot, call: onPage((page) => works(page.makeMemfd())) },
  "add a seal": {
    prepare: withMemfd,
    call: onPage(({ core, slot }) =>
      core.make(slot, (calls) => (calls as Calls).runtime_fs.fd_add_seals(0, 2)),
    ),
  },
  "allocate pages of a memfd": {
    prepare: withMemfd,
    call: onPage(({ core, slot }) =>
      core.make(slot, (calls) =>
        (calls as Calls).wasi_snapshot_preview1.fd_allocate(0, 0n, 32769n),
      ),
    ),
  },
  "cut a memfd and invalidate its reservations": {
    prepare: before((page) => {
      works(page.makeMemfd())
      const errno = page.allocate(0, 0, PAGE * 2)
      if (errno !== 0) throw new Error(`allocation: ${errno}`)
    }),
    call: onPage(({ core, slot }) => {
      const errno = core.truncate(slot, 0, 1, AS_ITSELF)
      if (errno !== 0) throw new Error(`shrink: ${errno}`)
    }),
  },
  "undo a batch after losing room to another file": {
    prepare: before((page, h) => {
      h.world.root.mount("/open", 18, 0o777)
      works(page.open("/open/first", Open.CREAT, true))
      works(h.open("/open/second", { flags: Open.CREAT, write: true }))
    }),
    call: (h) => {
      const page = new Page(h.world, slot)
      const { core } = h.world.kernel
      if (!(core instanceof TimedCore)) throw new Error("missing allocation clock")
      core.afterFirstStep(() => {
        const world = h.world
        const errno = writes(h.with(h.other), 0, 1)
        h.with(world)
        if (errno !== 0) throw new Error(`competing write: ${errno}`)
      })
      const errno = page.allocate(0, 0, 17 * PAGE)
      if (errno !== Errno.NOSPC) throw new Error(`allocation: ${errno}`)
    },
    several: true,
  },
  "seal a page descriptor": {
    prepare: withMemfd,
    call: onPage(({ core, slot }) =>
      core.make(slot, (_, host, process) => host.finishMemfd(process, 0)!),
    ),
  },
  // As after the first step of an open that empties a long file: the thread has the file too.
  "take back the descriptor of an open that fails": {
    prepare: before((page, { world: { kernel } }) => {
      works(page.open("/open/a"))
      const file = kernel.file(page.slot, 0)
      setProcessWord(kernel, page.slot, P.Uses, file + 1)
      kernel.words[FILE_BASE + file * F.WORDS + F.Refs]! += 1
    }),
    call: onPage(({ core, slot }) => {
      const errno = core.make(slot, (_, host, process) => {
        const { undo_open } = host.kernel as unknown as Undoing
        return undo_open(host.caller(process), 0)
      })
      if (errno !== 0 || core.kernel.file(slot, 0) !== NONE)
        throw new Error(`the descriptor stays: ${errno}`)
    }),
  },
  "close the last memfd": {
    prepare: withMemfd,
    call: onPage((page) => page.close(0)),
    several: true,
  },
}
const cases: Readonly<Record<string, Case>> = {
  "a page memfd allocation over the tmpfs limit leaves size and space unchanged"(f) {
    const h = new Hand(false)
    const { world } = h
    const page = pageOf(world, pageProcess(world))
    const path = "/open/reserved"
    world.root.mount("/open", 70, 0o777)
    const fd = page.open(path, Open.CREAT, true)
    f.isTrue("new file", fd >= 0)
    const before = h.head(Head.PAGES_LEFT)
    const result = page.allocate(fd, 0, 80 * PAGE)
    f.equal("insufficient room", result, Errno.NOSPC)
    f.equal("no partial length", world.root.look(path).size, 0)
    f.equal("no pages lost", h.head(Head.PAGES_LEFT), before)
    f.equal("close", page.close(fd), 0)
    f.isWhole(h)
  },
  "a page memfd interrupted at each store"(f) {
    for (const [name, stop] of Object.entries(memoryStops)) {
      const tried = tryAll(name, { ...stop, worker: PAGE_OWNER }, false, Fate.ENDS, () => [])
      f.wrong.push(...tried.bad)
      f.isTrue(name, tried.steps > 0)
      const cuts = goOnAfterEach((what, ...both) => f.equal(name + " " + what, ...both), stop)
      f.isTrue(name, cuts > 0)
      console.log(name, tried.steps, cuts)
    }
  },
  ...allocationCases((world) => pageOf(world, pageProcess(world))),
  ...PAGE_SOCKET_CASES,
  ...PAGE_PIPE_CASES,
  async "a page memfd starts at zero and only permits reads"(f) {
    const { world } = new Hand(false)
    const page = pageOf(world, PAGE_ITSELF)
    const { core, files } = page
    const step = async (work: () => number): Promise<number> => work()
    const bytes = new Uint8Array(BYTES_AT_ONCE + 3).fill(7)
    const name = new TextEncoder().encode("transfer")
    const fd = await files.createMemfd(bytes, name, step)
    f.isTrue("created", fd >= 0)
    f.equal("read from zero", page.read(fd), BYTES_AT_ONCE)
    f.equal("first byte", core.bytes[core.data], bytes[0])
    f.equal("tail", page.read(fd), 3)
    f.equal("write", page.write(fd, 1), -Errno.BADF)
    const errno = core.make(PAGE_ITSELF, ({ runtime_fs }) =>
      runtime_fs.fd_get_seals(fd, core.answer),
    )
    f.equal("get seals", errno, 0)
    f.equal("seal, shrink, grow and write", core.view.getUint32(core.answer, true), 15)
    f.equal("close", page.close(fd), 0)
  },
  "stat says the same to the page as to a program"(f) {
    const { world } = new Hand(false)
    world.root.mkfifo(NAMED_PIPE, 0o644)
    world.root.mkdir("/tmp", 0o1777)
    const rows = new FileRows(world.files)
    const fixed = new Map<string, string | number>([
      ["/etc/none", -Errno.NOENT],
      ["/etc/none/x", -Errno.NOENT],
      ["/etc/passwd/x", -Errno.NOTDIR],
      ["/etc/../etc/passwd/", -Errno.NOTDIR],
    ])
    for (const path of [
      "/",
      "/tmp",
      "/etc/passwd",
      "/etc/shadow",
      NAMED_PIPE,
      "/dev/tty",
      "/dev/null",
      "/bin/tool",
    ]) {
      const file = storedFile(rows, path)
      if (!file) throw new Error(`missing fixture: ${path}`)
      fixed.set(path, storedFacts(file, true))
    }
    const pages = world.tasks.map((task, i) => ({
      task,
      page: pageOf(world, pageProcess(world, USERS[i]!)),
    }))
    // Without a process of its own a call is root's.
    pages.push({ task: world.tasks[0]!, page: pageOf(world, PAGE_ITSELF) })
    const asked = pages.flatMap((asks) =>
      PATHS.flatMap((path) => [true, false].map((follow) => ({ ...asks, path, follow }))),
    )
    const unanswered = new Set<string>()
    for (const { task, page, path, follow } of asked) {
      const stat = newStat()
      const got = page.files.stat(path, follow, stat)
      if (got === undefined) {
        unanswered.add(path)
        continue
      }
      const seen = world.by.stat(task, AT_CWD, path, follow)
      const who = `${world.kernel.proc(task.slot, P.Uid)}${follow ? "" : ", without links"}`
      const [mine, theirs] =
        typeof seen === "number" ? [got, seen] : [got || ownFacts(stat), theirFacts(seen)]
      f.equal(`${path.slice(0, 40)} for ${who}`, mine, theirs)
      const expected = fixed.get(path)
      if (expected !== undefined) f.equal(`stored ${path} for ${who}`, mine, expected)
    }
    f.equal("paths without an answer", Array.from(unanswered).join(), "")
  },
  async "the page empties no file of the system behind a link that a program has put there just before"(
    f,
  ) {
    const all = new Swapped(f)
    const { core } = all.page.world.kernel
    if (!(core instanceof TimedCore)) throw new Error("no clock for the swap")
    // It asks for the time right before it takes the lock. From then on nobody can come between.
    core.beforeTime = () => {
      core.beforeTime = undefined
      all.swap()
    }
    const errno = await all.steps.changeFile(NAME, onlyInRust, (rust, acts) =>
      rust.open(NAME, EMPTIES, 0, { acts }),
    )
    f.equal("the page's open", errno, -Errno.ACCES)
    all.isUnharmed()
  },
  async "a file that a program swaps after the page's look at it is looked at once more"(f) {
    const all = new Swapped(f)
    const { page } = all
    const seen: Stat[] = []
    const replies: (number | undefined)[] = []
    const look = (): number => {
      const facts = page.files.look(NAME)
      if (facts === undefined || typeof facts === "number") return page.core.sure(facts)
      if (!facts.stat) return -Errno.NOENT
      seen.push(facts.stat)
      if (all.swaps === 0) all.swap()
      return facts.user
    }
    const errno = await all.steps.lookAndChange(look, onlyInRust, (rust) => {
      const reply = rust.open(NAME, EMPTIES, 0, { acts: ActsAs.File, expected: seen.at(-1) })
      replies.push(reply)
      return reply
    })
    const types = seen.map(({ type }) => type)
    f.equal("what the page saw", types.join(), [FileType.FILE, FileType.LINK].join())
    f.equal("what each try said", replies.join(), [-Errno.AGAIN, -Errno.ACCES].join())
    f.equal("the page's open", errno, -Errno.ACCES)
    all.isUnharmed()
  },
  async "a file that nobody swaps is empty after that"(f) {
    const all = new Swapped(f)
    const { page, steps } = all
    const handle = await steps.changeFile(NAME, onlyInRust, (rust, acts) =>
      rust.open(NAME, EMPTIES, 0, { acts }),
    )
    works(handle)
    f.equal("the end", page.files.close(handle), 0)
    f.equal("its size", all.sizeSeen, 0)
    f.equal("swaps", all.swaps, 0)
    f.isWhole(all.h)
  },
  "a core that can't start costs no process, and is tried again after a while"(f) {
    const h = new Hand(false)
    const { kernel } = h.world
    const { modules } = kernel.core as RustCore
    const told: unknown[] = []
    let [tries, now, works] = [0, 0, false]
    const start = (): RustCore => {
      tries++
      if (!works) throw new Error("no memory")
      return kernel.core as RustCore
    }
    const core = new PageCore(
      kernel,
      modules,
      (e) => told.push(e),
      start,
      () => now,
    )
    const files = new FilesInRust(core)
    const look = (): number | undefined => files.stat("/etc/passwd", true, newStat())
    const before = processesOf(h.world)
    // One that is made before somebody needs it says nothing when it fails, and the first look tries again at once.
    core.makeReady()
    f.equal("early tries", tries, 1)
    f.equal("what the early try told", told.length, 0)
    tries = 0
    // How long nothing is tried after each start that fails, in seconds.
    const pauses: number[] = []
    for (let since = 0; pauses.length < 9; since = now) {
      f.equal("a look without the core", look(), undefined)
      const sofar = tries
      while (tries === sofar) {
        now += 500
        f.equal("a look in the pause", look(), undefined)
      }
      pauses.push((now - since) / 1000)
    }
    f.equal("pauses", pauses.join(), "1,2,4,8,16,32,60,60,60")
    f.equal("tries", tries, pauses.length + 1)
    f.equal("times it was told", told.length, tries)
    f.equal("what was told", String(told[0]), "Error: no memory")
    f.equal("processes", processesOf(h.world), before)
    works = true
    now += 60_000
    f.equal("a look with the core", look(), 0)
    f.equal("processes with the page's", processesOf(h.world), before + 1)
    f.isWhole(h)
  },
  "the page's process begins in the root directory, which its programs find at the fourth descriptor"(
    f,
  ) {
    const h = new Hand(false)
    const { by, kernel } = h.world
    const slot = pageProcess(h.world)
    const task = makeTask(slot, kernel.proc(slot, P.Pid), slot)
    f.equal("it begins", kernel.core?.settleIn(slot), 0)
    const program = new Program(h.world, false).as(task)
    const directory = 3
    for (const fd of [0, 1, 2, directory, 4]) {
      const errno = program.call("fd_prestat_get", fd)
      f.equal(`preopen ${fd}`, errno, fd === directory ? 0 : Errno.BADF)
      if (fd === directory) f.equal("the length of the name", program.word(1), 1)
    }
    f.equal("the name", program.call("fd_prestat_dir_name", directory, 1), 0)
    f.equal("the preopened directory", program.bytes[program.out], "/".charCodeAt(0))
    f.equal("where it works", program.call("getcwd", 1), 0)
    const length = new DataView(program.memory.buffer).getUint32(program.outs[1]!, true)
    f.equal("the length of the working directory", length, 1)
    f.equal("the working directory", program.bytes[program.out], "/".charCodeAt(0))
    const root = by.stat(task, AT_CWD, "/", true)
    const seen = by.fstat(task, directory)
    if (typeof root === "number" || typeof seen === "number") throw new Error("cannot stat root")
    f.equal("the directory", seen.ino, root.ino)
    f.equal("the volume", seen.dev, root.dev)
    f.isTrue("a path from there", typeof by.stat(task, directory, "etc/passwd", true) === "object")
    const names = by.list(task, directory)
    f.isTrue("a list", typeof names !== "number" && names.some((entry) => entry.name === "etc"))
    f.isWhole(h)
  },
  "without room for its process the page tries again after a while"(f) {
    const h = new Hand(false)
    const { kernel } = h.world
    const { modules } = kernel.core as RustCore
    let [last, now] = [-1, 0]
    for (let slot = 0; slot >= 0; slot = tryCreateHost(kernel, PAGE_OWNER)) last = slot
    const makeCore = (): RustCore => kernel.core as RustCore
    const files = new FilesInRust(new PageCore(kernel, modules, fail, makeCore, () => now))
    const stat = newStat()
    const look = (): number | undefined => files.stat("/etc/passwd", true, stat)
    const before = unlocked(h.world)
    f.equal("a look", look(), undefined)
    f.equal("what the page hears", files.sure(look()), -Errno.AGAIN)
    f.equal("what it knows", ownFacts(stat), ownFacts(newStat()))
    f.equal("changes", differences(unlocked(h.world), before).join("; "), "")
    endProcess(kernel, last, 0)
    f.equal("a look in the pause", look(), undefined)
    now += PAUSE_MS
    f.equal("a look with room", look(), 0)
    f.equal("the size", stat.size, h.look("/etc/passwd").size)
    f.isWhole(h)
  },
  "a look that has to wait says nothing about the file"(f) {
    class Waiting extends PageCore {
      override make(): number {
        return BLOCK
      }
    }
    const { kernel } = new Hand(false).world
    const { modules } = kernel.core as RustCore
    const files = new FilesInRust(new Waiting(kernel, modules, fail))
    const stat = newStat()
    f.equal("the look", files.stat("/etc/passwd", true, stat), BLOCK)
    f.equal("what it knows", ownFacts(stat), ownFacts(newStat()))
  },
  "a call with two paths has room for the longest ones"(f) {
    const h = new Hand(false)
    const page = pageOf(h.world, pageProcess(h.world))
    const long = (name: string): string => `/open/${"./".repeat(2044)}${name}`
    const { ino } = h.look("/open/a")
    f.equal("the rename", page.rename(long("a"), long("c")), 0)
    f.equal("the old name", page.files.stat("/open/a", true, newStat()), -Errno.NOENT)
    f.equal("the file with the new name", h.look("/open/c").ino, ino)
    f.isWhole(h)
  },
  "a file of /proc says the same to the page as to a program"(f) {
    const h = new Hand(false)
    h.addProc()
    const page = pageOf(h.world, pageProcess(h.world))
    const own = ["stat", "status", "statm", "comm", "cmdline"].map(
      (name) => `${h.task.pid}/${name}`,
    )
    const ofMachine = ["cpuinfo", "loadavg", "meminfo", "stat", "uptime", "sys/kernel/pid_max"]
    // Both read at the same moment.
    const { now } = still
    const moment = now()
    still.now = () => moment
    try {
      f.equal("the shared clock is frozen", sharedNow(), moment)
      for (const name of ofMachine.concat(own)) {
        const text = page.files.textOf(openIn(h, `/proc/${name}`))
        const fd = page.open(`/proc/${name}`)
        const bytes = page.read(fd)
        f.equal(name, text instanceof Uint8Array ? asText(text) : text, asText(page.got(bytes)))
        f.isTrue(`${name} is empty`, bytes > 0 || name.endsWith("cmdline"))
        f.equal("the end", page.close(fd), 0)
      }
    } finally {
      still.now = now
    }
    f.isWhole(h)
  },
  "the page and a program both lose a process file after the parent collects it"(f) {
    const h = new Hand(false)
    h.addProc()
    const gone = childOf(h, h.task)
    const page = pageOf(h.world, pageProcess(h.world))
    const fd = h.open(`/proc/${gone.pid}/status`)
    const open = h.row(fd, F.Target)
    endProcess(h.world.kernel, gone.slot, 0)
    f.equal("its parent hears of it", wait(h), 0)
    f.equal("the file", page.files.textOf(open), -Errno.SRCH)
    f.equal("the program", h.world.by.read(h.task, fd, new Uint8Array(100)), -Errno.SRCH)
    f.equal("another file", page.files.textOf(openIn(h, "/etc/passwd")), -Errno.BADF)
    f.equal("no file", page.files.textOf(0), -Errno.BADF)
    f.isWhole(h)
  },
  async "the page mounts nothing through /proc/self, where it has no process of its own"(f) {
    const h = new Hand(false)
    h.addProc()
    const path = "/proc/self/cwd/d"
    const { volumes: bare } = pageOf(h.world, pageProcess(h.world))
    f.equal("the bare mount", bare.mount(path, 0o755, FEW_PAGES), -Errno.NOENT)
    f.equal("the bare unmount", bare.unmount(path), -Errno.NOENT)
    const volumes = new OwnVolumes(h.world)
    f.equal("mount", await volumes.mount(path), -Errno.ACCES)
    f.isTrue("mount by name", (await volumes.mount(PLACE)) > 0)
    f.equal("unmount", await volumes.unmount(path), -StoreErrno.XDEV)
    f.equal("unmount by name", await volumes.unmount(PLACE), 0)
    f.isWhole(h)
  },
  async "a volume stays while a program cuts a file in it by its name"(f) {
    const h = new Hand(false)
    const { kernel } = h.world
    const volumes = new OwnVolumes(h.world)
    f.isTrue("mount", (await volumes.mount(PLACE)) > 0)
    const root = await volumes.rootAt(PLACE)
    if (typeof root === "number") throw new Error(`no volume at ${PLACE}: ${root}`)
    const path = `${PLACE}/long`
    makeFarApart(h, path)
    if (!(kernel.core instanceof TimedCore)) throw new Error("no clock for the cut")
    const between: Promise<Unmounted>[] = []
    kernel.core.afterFirstStep(() => between.push(volumes.unmountAtOnce(root)))
    f.equal("cut", truncate(h, path, 1), 0)
    const said = (await Promise.all(between)).map(({ errno }) => errno)
    f.equal("unmount in between", said.join(), String(-Errno.BUSY))
    f.equal("its size", h.look(path).size, 1)
    f.equal("unmount after that", await volumes.unmount(PLACE), 0)
    f.isWhole(h)
  },
  async "programs see what the page mounts, and no more when it takes that away"(f) {
    const h = new Hand(false)
    const volumes = new OwnVolumes(h.world)
    const before = h.look(PLACE).ino
    f.isTrue("it is mounted", (await volumes.mount(PLACE)) > 0)
    f.isTrue("a program sees the old directory", h.look(PLACE).ino !== before)
    f.equal("the same again", await volumes.mount(PLACE), -Errno.BUSY)
    f.equal("the end", await volumes.unmount(PLACE), 0)
    f.equal("the directory afterwards", h.look(PLACE).ino, before)
    f.equal("another end", await volumes.unmount(PLACE), -Errno.INVAL)
    f.isWhole(h)
  },
  "an answer wakes only the process that has asked, and only once"(f) {
    const h = new Hand(false)
    const { files, root, tasks } = h.world
    const page = pageOf(h.world, pageProcess(h.world))
    const questions = new QuestionsInRust(page.core)
    const { task } = h
    const other = tasks[STRANGER]!
    const asked = asks(h)
    const ofOther = asks(h, other)
    /** What the page hears, and who is woken by that. */
    const answers = (about: Question, errno: number): string => {
      let isHeard: boolean | undefined
      const woken = wokenBy(h.world, () => (isHeard = questions.answer(about, errno)))
      return `${isHeard}: ${woken.join()}`
    }
    const { number } = ofOther
    f.equal("an answer to another question", answers({ ...asked, number }, 0), "false: ")
    f.equal("the answer", answers(asked, -Errno.IO), `true: ${task.slot}`)
    f.equal("the same again", answers(asked, 0), "false: ")
    f.equal("what the asker hears", looksFor(h, task), Errno.IO)
    f.equal("the other one", looksFor(h, other), Ended.WAITS)
    const again = asks(h)
    root.mkdir(WANTED)
    f.equal("that it is there", answers(again, 0), `true: ${task.slot}`)
    f.equal("then the asker looks again", files.questions.stateOf(task.slot), -Errno.AGAIN)
    f.equal("what it finds", looksFor(h, task), 0)
    f.equal("the answer for the other one", answers(ofOther, -Errno.NOENT), `true: ${other.slot}`)
    f.isWhole(h)
  },
  "the page makes none of these calls with the lock in its hands, or in those of another one"(f) {
    const h = new Hand(false)
    h.addProc()
    const page = pageOf(h.world, pageProcess(h.world))
    const { core } = page
    const { mutex } = page.world.kernel
    const keeper = new LockKeeper(h.world.kernel, OTHER)
    const open = openIn(h, "/proc/uptime")
    const calls: Readonly<Record<string, () => unknown>> = {
      mount: () => page.volumes.mount(PLACE, 0o755, 10),
      unmount: () => page.volumes.unmount("/proc"),
      "a file of /proc": () => page.files.textOf(open),
    }
    const before = unlocked(h.world)
    for (const [what, call] of Object.entries(calls)) {
      mutex.take()
      const answer = call()
      const said = messageOf(() => core.sure(undefined))
      mutex.drop()
      f.equal(`${what}: with the page's lock`, answer, undefined)
      f.equal(`${what}: why`, said, HAS_LOCK)
      keeper.take()
      const thrown = thrownBy(call)
      keeper.drop()
      f.equal(`${what}: with another one's`, thrown, "LockTaken")
      f.equal(`${what}: changes`, differences(unlocked(h.world), before).join("; "), "")
    }
    f.isTrue("a file of /proc with the lock free", page.files.textOf(open) instanceof Uint8Array)
    f.equal("the end of /proc, which has an open file", page.volumes.unmount("/proc"), -Errno.BUSY)
    f.isTrue("a mount with the lock free", page.volumes.mount(PLACE, 0o755, 10)! > 0)
    f.isWhole(h)
  },
  "another one goes on where the page stopped"(f) {
    const all = Object.entries(stops).flatMap(([name, stop]) =>
      [false, true].map((durable) => ({ name, stop, durable })),
    )
    for (const { name, stop, durable } of all) {
      const { steps, bad } = tryAll(
        name,
        { ...stop, worker: PAGE_OWNER },
        durable,
        Fate.ENDS,
        (world) => auditWatches(world.kernel).concat(auditEpolls(world.kernel)),
      )
      f.wrong.push(...bad)
      f.isTrue(`${name}: nothing to stop at`, steps > 0)
      console.log(`   ${name}${durable ? " (on disk)" : ""}: ${steps} steps`)
    }
  },
  "the page goes on where its call was cut off"(f) {
    for (const [name, stop] of Object.entries(stops)) {
      const steps = goOnAfterEach((what, ...both) => f.equal(`${name}: ${what}`, ...both), stop)
      f.isTrue(`${name}: nothing to cut`, steps > 0)
    }
  },
  "a call that finds the lock taken has done nothing, and is made again"(f) {
    const h = new Hand(false)
    const page = pageOf(h.world, pageProcess(h.world))
    const keeper = new LockKeeper(h.world.kernel, OTHER)
    const before = unlocked(h.world)
    keeper.take()
    const thrown = thrownBy(() => page.open("/open/fresh", Open.CREAT, true))
    f.equal("what it throws", thrown, "LockTaken")
    f.equal("changes", differences(unlocked(h.world), before).join("; "), "")
    f.isTrue("the page took the lock away", h.world.lockHolder === OTHER + 1)
    keeper.drop()
    f.equal("the descriptor", page.open("/open/fresh", Open.CREAT, true), 0)
    f.isWhole(h)
  },
  "the page sees a closed pipe end and a writer with no readers"(f) {
    const h = new Hand(false)
    const page = pageOf(h.world, pageProcess(h.world))
    page.pipe()
    const unopened = 50
    f.equal("reader with a writer", page.events.hasEnded(READ, true), 0)
    f.equal("writer with a reader", page.events.hasEnded(WRITE, true), 0)
    f.equal("unopened", page.events.hasEnded(unopened, true), 1)
    f.equal("the wait", page.events.hasEnded(WRITE, false), BLOCK)
    const woken = wokenBy(h.world, () => works(h.other.processes.close(page.slot, READ)))
    f.equal("woken by the end of the reader", woken.join(), String(page.slot))
    f.equal("the wait afterwards", page.events.hasEnded(WRITE, false), 1)
    f.equal("closed reader", page.events.hasEnded(READ, true), 1)
    f.equal("writer without a reader", page.events.hasEnded(WRITE, true), 1)
    f.equal("still unopened", page.events.hasEnded(unopened, true), 1)
    f.isWhole(h)
  },
  "the page's epoll says what Linux says"(f) {
    const h = new Hand(false)
    const page = pageOf(h.world, pageProcess(h.world))
    const { kernel } = page.world
    page.pipe()
    const mine = page.events.epoll()!
    works(mine)
    const edge = EpollBit.ET
    for (const [how, fd, events, want] of [
      [Ctl.ADD, READ, Ready.In | Ready.End | edge, 0],
      [Ctl.ADD, READ, Ready.In, -Errno.EXIST],
      [Ctl.MOD, WRITE, Ready.Out, -Errno.NOENT],
      [Ctl.ADD, WRITE, Ready.Out | edge, 0],
      [Ctl.MOD, WRITE, Ready.Out | EpollBit.ONESHOT, 0],
      [Ctl.ADD, 50, Ready.In, -Errno.BADF],
      [Ctl.DEL, 50, 0, -Errno.BADF],
      [9, READ, Ready.In, -Errno.INVAL],
    ] as const)
      f.equal(`control ${how} of ${fd}`, page.events.control(mine, how, fd, events), want)
    /** What it tells until nothing is left. Then the page is woken by the next change. */
    const tells = (when: string, ...want: readonly (readonly [fd: number, events: number])[]) => {
      const got: string[] = []
      const tell = (fd: number, events: number): void => void got.push(`${fd}: ${events}`)
      let count = page.events.wait(mine, 1, tell)
      while (count! > 0) count = page.events.wait(mine, 1, tell)
      f.equal(`the last answer ${when}`, count, BLOCK)
      f.equal(when, got.join(), want.map(([fd, events]) => `${fd}: ${events}`).join())
    }
    tells("at the beginning", [WRITE, Ready.Out])
    tells("without a change")
    const wakes = kernel.proc(page.slot, P.Wake)
    page.write(WRITE, 100)
    f.isTrue("nobody woke the page", kernel.proc(page.slot, P.Wake) !== wakes)
    tells("after a write", [READ, Ready.In])
    page.close(WRITE)
    tells("at the end", [READ, Ready.In | Ready.Hup])
    f.isWhole(h)
    f.equal("the rows of epoll", auditEpolls(page.world.kernel).join("; "), "")
  },
  "many news of an epoll come in more than one call"(f) {
    const h = new Hand(false)
    const page = pageOf(h.world, pageProcess(h.world))
    const { events } = page
    pipeAndEpoll(page, READ, WRITE)
    page.write(WRITE, 1)
    const told: number[] = []
    f.equal(
      "room for one",
      events.wait(EPOLL, 1, (fd) => told.push(fd)),
      1,
    )
    f.equal(
      "room for more than there is",
      events.wait(EPOLL, 10_000, (fd) => told.push(fd)),
      2,
    )
    f.equal("what was told", new Set(told).size, 2)
    f.isWhole(h)
  },
  "the page hears of files as a program does"(f) {
    const both = new TwoWatchers(f)
    const { h } = both
    f.equal("the number of the first watcher", both.number, 0)
    for (const [path, mask] of WATCHED) both.add(path, mask)
    f.equal("before anything has happened", both.inRust.take(new Uint8Array(BYTES_AT_ONCE)), 0)
    const before = both.wakes
    works(-mkdir(h, "/open/more"))
    const file = h.open("/open/more/file", { flags: Open.CREAT, write: true })
    works(
      file,
      -writes(h, file, 100),
      -renames(h, "/open/a", "/open/more/a"),
      -unlink(h, "/open/b"),
    )
    f.isTrue("nobody woke the page", both.wakes !== before)
    both.compare("changes")
    for (const number of [1, 2, 2, 50]) both.remove(number)
    both.compare("the ends of watches")
    both.isWhole()
  },
  "news that need more than one read come whole and in their order"(f) {
    const both = new TwoWatchers(f)
    both.add("/open", ALL_CHANGES)
    const { h } = both
    const [short, long] = ["/open/a", `/open/${"n".repeat(200)}`]
    for (let i = 0; i < 40; i++) works(-renames(h, short, long), -renames(h, long, short))
    both.compare("many moves")
    both.isWhole()
  },
  "a call for a watch that finds the lock taken has done nothing"(f) {
    const both = new TwoWatchers(f)
    const { h, inRust } = both
    both.add("/open/a", ALL_CHANGES)
    works(h.open("/open/a"))
    const keeper = new LockKeeper(h.world.kernel, OTHER)
    const before = unlocked(h.world)
    keeper.take()
    const errorOf = (call: () => unknown): string => {
      try {
        return String(call())
      } catch (error) {
        return (error as Error).constructor.name
      }
    }
    f.equal(
      "a new watch",
      errorOf(() => inRust.add("/open/b", ALL_CHANGES)),
      "LockTaken",
    )
    f.equal(
      "the end of one",
      errorOf(() => inRust.remove(1)),
      "LockTaken",
    )
    // The page waits for the lock before it reads again.
    f.equal(
      "the news",
      errorOf(() => inRust.take(new Uint8Array(BYTES_AT_ONCE))),
      "undefined",
    )
    f.equal("changes", differences(unlocked(h.world), before).join("; "), "")
    keeper.drop()
    both.compare("the news with the lock free")
    both.isWhole()
  },
  "a page that finds the lock taken after it has made its watcher goes on with that one"(f) {
    const h = new Hand(false)
    const { words, at } = h.world
    const keeper = new LockKeeper(h.world.kernel, OTHER)
    const slot = pageProcess(h.world)
    const hasOne = (): boolean => words[INOTIFY_BASE + Inotify.State] !== InotifyState.FREE
    let isOver = false
    const page = pageOf(h.world, slot, () => {
      if (isOver || !hasOne() || words[at.base + Head.LOCK] !== 0) return
      isOver = true
      keeper.take()
    })
    const watches = page.watches()
    let error: unknown
    try {
      watches.open()
    } catch (thrown) {
      error = thrown
    }
    f.equal("what it throws", (error as Error | undefined)?.constructor.name, "LockTaken")
    keeper.drop()
    f.equal("the watcher", watches.open(), 0)
    f.equal("the next descriptor", page.open("/etc/passwd"), 1)
    f.isWhole(h)
  },
  "the page retries watch calls after dropping its own lock"(f) {
    const { h, inRust } = new TwoWatchers(f)
    const page = pageOf(h.world, pageProcess(h.world))
    const { mutex } = page.world.kernel
    const watches = page.watches()
    f.equal(
      "no descriptor",
      thrownBy(() => watches.add("/open/a", ALL_CHANGES)),
      "VfsErrnoError",
    )
    mutex.take()
    for (const [what, call] of [
      ["a watcher", () => watches.open()],
      ["a watch", () => page.watches(0).add("/open/a", ALL_CHANGES)],
      ["the end of one", () => page.watches(0).remove(1)],
    ] as const)
      f.equal(what, thrownBy(call), "LockTaken")
    f.equal("the news", page.watches(0).take(new Uint8Array(BYTES_AT_ONCE)), undefined)
    mutex.drop()
    f.equal("the news afterwards", inRust.take(new Uint8Array(BYTES_AT_ONCE)), 0)
    f.isWhole(h)
  },
  "a read of an empty pipe is made again when there is something"(f) {
    const h = new Hand(false)
    const page = pageOf(h.world, pageProcess(h.world))
    page.pipe()
    f.equal("the first read", page.read(0), BLOCK)
    const woken = wokenBy(h.world, () => f.equal("the write", page.write(1, 100, 9), 100))
    f.equal("woken by the write", woken.join(), String(page.slot))
    f.equal("the second read", page.read(0), 100)
    f.equal("its bytes", page.got(100).join(), new Uint8Array(100).fill(9).join())
    f.equal("the third read", page.read(0), BLOCK)
    f.equal("the write's end", page.close(1), 0)
    f.equal("the last read", page.read(0), 0)
    f.isWhole(h)
  },
  "a write that nobody can read says so, and no signal comes"(f) {
    const h = new Hand(false)
    const page = pageOf(h.world, pageProcess(h.world))
    page.pipe()
    page.close(0)
    f.equal("the write", page.write(1, 100), -Errno.PIPE)
    f.equal("signals", signalsOf(h.world, page.slot), 0)
    f.isWhole(h)
  },
  "a write into a pipe that gets full says how much went in"(f) {
    const h = new Hand(false)
    const page = pageOf(h.world, pageProcess(h.world))
    page.pipe()
    const sent = [page.write(1, 100, 1)]
    for (let value = 2; sent.at(-1) !== BLOCK; value++)
      sent.push(page.write(1, BYTES_AT_ONCE, value))
    sent.pop()
    f.isTrue(`no write was cut: ${sent.join()}`, sent.at(-1)! < BYTES_AT_ONCE)
    const came: number[] = sent.map(() => 0)
    for (let count = page.read(0); count !== BLOCK; count = page.read(0))
      for (const value of page.got(count)) came[value - 1]!++
    f.equal("bytes of each write", came.join(), sent.join())
    f.isWhole(h)
  },
  "a write that finds the lock taken after a part says how much went in"(f) {
    const h = new Hand(false)
    const { words, at } = h.world
    const keeper = new LockKeeper(h.world.kernel, OTHER)
    // Between the two steps of the write below somebody else takes the lock.
    let before = -1
    const takeBetween = (): void => {
      if (before < 0 || words[PIPE_BASE + Pipe.Head] === before) return
      if (words[at.base + Head.LOCK] !== 0) return
      before = -1
      keeper.take()
    }
    const page = pageOf(h.world, pageProcess(h.world), takeBetween)
    page.pipe()
    const full = fillUp(page)
    f.equal("a read", page.read(READ, PIPE_BUF), PIPE_BUF)
    before = words[PIPE_BASE + Pipe.Head]!
    f.equal("the write", page.write(WRITE, 2 * PIPE_BUF, NEW), PIPE_BUF)
    f.equal("who had the lock", h.world.lockHolder, OTHER + 1)
    keeper.drop()
    f.isTrue("other bytes", isSame(restOf(f, page, BLOCK), twoParts(full - PIPE_BUF, PIPE_BUF)))
    f.isWhole(h)
  },
  "a write whose descriptor goes after a part says how much went in"(f) {
    const h = new Hand(false)
    const { words, at } = h.world
    // Between the two steps of the write below somebody closes the pipe, so nobody can write the rest.
    let before = -1
    const closes: number[] = []
    const closeBetween = (): void => {
      if (before < 0 || words[PIPE_BASE + Pipe.Head] === before) return
      if (words[at.base + Head.LOCK] !== 0) return
      before = -1
      closes.push(h.other.processes.close(page.slot, WRITE))
    }
    const page = pageOf(h.world, pageProcess(h.world), closeBetween)
    page.pipe()
    const full = fillUp(page)
    f.equal("a read", page.read(READ, PIPE_BUF), PIPE_BUF)
    before = words[PIPE_BASE + Pipe.Head]!
    f.equal("the write", page.write(WRITE, 2 * PIPE_BUF, NEW), PIPE_BUF)
    f.equal("closes in between", closes.join(), "0")
    f.equal("the next one", page.close(WRITE), -Errno.BADF)
    f.isTrue("other bytes", isSame(restOf(f, page, 0), twoParts(full - PIPE_BUF, PIPE_BUF)))
    f.equal("the end of the pipe, once more", page.read(READ), 0)
    f.isWhole(h)
  },
  "a file that is on the disk is asked for once, and read when it is there"(f) {
    const h = new Hand(true)
    const page = pageOf(h.world, pageProcess(h.world))
    const { words, at } = h.world
    const w = words.subarray(at.base)
    const fd = page.open("/etc/passwd")
    const { ino } = h.look("/etc/passwd")
    const map = at.inode + ino * InodeField.WORDS + InodeField.DIRECT
    const question = Head.LOADS + (FIRST_PROCESS_LOAD + page.slot) * LoadField.WORDS
    const kept = w[map]!
    w[map] = COLD_MAP
    f.equal("the read", page.read(fd), BLOCK)
    f.equal("the question", w[question + LoadField.STATE], LoadState.ASKED)
    f.equal("the same read", page.read(fd), BLOCK)
    f.equal("the same question", w[question + LoadField.STATE], LoadState.ASKED)
    w[map] = kept
    w[question + LoadField.STATE] = LoadState.DONE
    f.equal("the read afterwards", page.read(fd), 100)
    page.files.over()
    f.equal("the question after that step", w[question + LoadField.STATE], LoadState.NONE)
    f.isWhole(h)
  },
  "a new terminal has its owner, settings and empty rings"(f) {
    for (const isUnseen of [false, true]) {
      const h = new Hand(false)
      const page = pageOf(h.world, PAGE_ITSELF)
      f.equal("the first terminal", page.makeTerminal(isUnseen), FIRST)
      const expected = freshTerminal(ROWS, COLUMNS, USERS[1]!.uid, isUnseen)
      checkTerminal(f, isUnseen ? "unseen" : "visible", h.world.words, expected)
      f.isWhole(h)
    }
  },
  "the number of the console is only for a terminal that nobody sees"(f) {
    const h = new Hand(false)
    const page = pageOf(h.world, PAGE_ITSELF)
    h.world.kernel.words[G.First] = h.task.slot + 1
    f.equal("one for a person", page.makeTerminal(), CONSOLE_TERMINAL + 1)
    f.equal("one that nobody sees", page.makeTerminal(true), CONSOLE_TERMINAL)
    f.equal("another one for a person", page.makeTerminal(), CONSOLE_TERMINAL + 2)
  },
  "the page drains the output before hanging up the terminal"(f) {
    for (const bytes of [0, 1, BYTES_AT_ONCE - 1, BYTES_AT_ONCE, 2 * BYTES_AT_ONCE + 1]) {
      const h = new Hand(false)
      const page = pageOf(h.world, pageProcess(h.world))
      withTerminal(page)
      for (let left = bytes; left > 0; left -= BYTES_AT_ONCE) {
        const count = Math.min(left, BYTES_AT_ONCE)
        f.equal("written", page.write(0, count, 0x61), count)
      }
      const expected = afterDrain(h.world.words, bytes)
      const pieces = page.drain()
      f.equal(`${bytes} bytes`, pieces.join(""), "a".repeat(bytes))
      f.equal("the pieces", pieces.length, Math.floor(bytes / BYTES_AT_ONCE) + 1)
      checkTerminal(f, `after ${bytes} bytes`, h.world.words, expected)
      f.equal("a write afterwards", page.write(0, 1), -Errno.IO)
      f.equal("a read afterwards", page.read(0), 0)
      f.isWhole(h)
    }
  },
  "nobody prints between two pieces of the rest"(f) {
    const h = new Hand(false)
    const page = pageOf(h.world, pageProcess(h.world))
    const program = pageOf(h.world, pageProcess(h.world))
    withTerminal(page)
    program.openTerminal()
    page.write(0, BYTES_AT_ONCE, 0x61)
    f.equal("the first piece", page.core.ready!.takeRest(page.slot, FIRST)?.length, BYTES_AT_ONCE)
    f.equal("a program that prints", program.write(0, 1), BLOCK)
    f.equal("the last piece", page.core.ready!.takeRest(page.slot, FIRST)?.length, 0)
    f.equal("the program afterwards", program.write(0, 1), -Errno.IO)
    f.isWhole(h)
  },
  "the page types, looks, changes the size and goes, and a program sees all of it"(f) {
    const h = new Hand(false)
    const page = pageOf(h.world, pageProcess(h.world))
    const { terminals } = page
    page.makeTerminal()
    f.isTrue("nobody has had it open", !terminals.isLeft(FIRST))
    f.equal("the descriptor", page.openTerminal(), 0)
    const { kernel } = h.world
    f.isTrue("it closes when a program begins", (kernel.proc(page.slot, P.Fds) & FD_CLOEXEC) !== 0)
    f.equal("the terminal of the page's session", kernel.proc(page.slot, P.Terminal), 0)
    f.equal("a read of nothing", page.read(0), BLOCK)
    f.equal("typed", page.type("hello\r"), 6)
    f.equal("the echo", page.look(), "hello\r\n")
    f.equal("the line", page.read(0), 6)
    f.equal("its bytes", new TextDecoder().decode(page.got(6)), "hello\n")
    f.equal("printed", page.write(0, 3, 0x61), 3)
    f.equal("the first two", page.look(2), "aa")
    f.equal("the rest", page.look(), "a")
    f.equal("nothing more", page.look(), "")
    terminals.askSize(FIRST, 50, 132)
    const size = [T.Rows, T.Columns].map((word) => terminalWord(h.world.kernel, FIRST, word))
    f.equal("the size", size.join(), "50,132")
    terminals.askEnd(FIRST)
    f.equal("a read at the end", page.read(0), 0)
    f.equal("a write at the end", page.write(0, 1), -Errno.IO)
    f.equal("the last side", page.close(0), 0)
    f.isTrue("somebody has it still", !isOpen(h.world.kernel, FIRST))
    f.isWhole(h)
  },
  "keys that are typed while somebody has the lock are not typed twice"(f) {
    const h = new Hand(false)
    const page = pageOf(h.world, pageProcess(h.world))
    withTerminal(page)
    const keeper = new LockKeeper(h.world.kernel, OTHER)
    keeper.take()
    f.equal("typed", page.type("x\r"), 2)
    f.equal("the echo before anybody has looked after it", page.look(), "")
    keeper.drop()
    looksAfter(h)
    f.equal("the echo afterwards", page.look(), "x\r\n")
    f.equal("the line", page.read(0), 2)
    f.equal("the next one", page.read(0), BLOCK)
    f.isWhole(h)
  },
  "what is typed and printed goes on at the beginning of its ring"(f) {
    const h = new Hand(false)
    const page = pageOf(h.world, pageProcess(h.world))
    withTerminal(page)
    const [lineBytes, count] = [100, 30]
    let echo = ""
    // All of it is longer than each of the rings, and no two lines are the same. One look needs several pieces.
    for (let round = 0; round < 12; round++) {
      const lines = Array.from({ length: count }, (_, line) =>
        `${round} ${line} `.padEnd(lineBytes - 1, "abcdefghijk"),
      )
      const ended = (end: string): string => lines.map((line) => line + end).join("")
      f.equal(`round ${round}, typed`, page.type(ended("\r")), lineBytes * count)
      echo += ended("\r\n")
      const came = lines.map(() => new TextDecoder().decode(page.got(page.read(0))))
      f.isTrue(`round ${round}: other lines`, came.join("") === ended("\n"))
      if (round % 4 !== 3) continue
      f.isTrue(`round ${round}: another echo`, page.look(2 * echo.length) === echo)
      echo = ""
    }
    f.isWhole(h)
  },
  "the page gets a terminal when programs can have no more"(f) {
    const h = new Hand(false)
    const page = pageOf(h.world, pageProcess(h.world))
    const ofPrograms = Array.from({ length: MAX_TERMINALS }, () =>
      h.world.by.call(h.task, "tty_openpt", PtyFlag.NOCTTY),
    )
    const refused = ofPrograms.indexOf(-Errno.NOSPC)
    f.equal("how many programs can have", refused, MAX_TERMINALS - Kept.Terminals)
    f.equal("the page's one", page.makeTerminal(), refused)
    f.isWhole(h)
  },
  "the page types more than there is room for"(f) {
    const h = new Hand(false)
    const page = pageOf(h.world, pageProcess(h.world))
    withTerminal(page)
    const keeper = new LockKeeper(h.world.kernel, OTHER)
    keeper.take()
    const keys = `${"x".repeat(99)}\r`.repeat(100)
    let sent = 0
    for (let count = -1; count !== 0; sent += count) count = page.type(keys.slice(sent % 100))
    f.isTrue(`all of it: ${sent}`, sent > 0 && sent < 100_000)
    keeper.drop()
    looksAfter(h)
    let came = 0
    for (let count = page.read(0); count !== BLOCK; count = page.read(0)) {
      came += count
      while (page.look() !== "");
    }
    f.equal("whole lines that came", came, sent - (sent % 100))
    f.isWhole(h)
  },
  "a lock that somebody has is there for the page when they give it back"(f) {
    const h = new Hand(false)
    const page = pageOf(h.world, pageProcess(h.world))
    const rival = new Rival(h)
    openLocked(page)
    const all = [
      { kind: LockKind.FLOCK, ask: (mayWait: boolean) => page.flock(LockMode.WRITE, mayWait) },
      {
        kind: LockKind.PROCESS,
        ask: (mayWait: boolean) => page.lock(LockMode.WRITE, [5, 9], mayWait),
      },
    ]
    for (const { kind, ask } of all) {
      f.equal(`${kind}: the other one's lock`, rival.lock(kind, LockMode.WRITE, [0, 5]), 0)
      f.equal(`${kind}: without waiting`, ask(false), -LockErrno.AGAIN)
      f.equal(`${kind}: the first try`, ask(true), BLOCK)
      const woken = wokenBy(h.world, () => works(rival.lock(kind, LockMode.NONE, ALL_BYTES)))
      f.equal(`${kind}: woken by the rival's end`, woken.join(), String(page.slot))
      f.equal(`${kind}: the second try`, ask(true), 0)
      f.equal(`${kind}: the other one`, rival.lock(kind, LockMode.READ, [9, 9]), -LockErrno.AGAIN)
    }
    f.isWhole(h)
  },
  "the page's locks wait until the tables are free, and are refused under its own lock"(f) {
    const h = new Hand(false)
    const page = pageOf(h.world, pageProcess(h.world))
    replaceLocked(h)
    const row = h.world.rowOf(h.look(LOCKED))
    openLocked(page)
    f.equal("the page's range", page.lock(LockMode.WRITE, [0, 9]), 0)
    const rival = new Rival(h)
    f.equal("the rival's range", rival.lock(LockKind.PROCESS, LockMode.WRITE, [50, 59]), 0)
    f.equal("the wait", page.lock(LockMode.WRITE, [40, 50], true), BLOCK)
    const calls: Readonly<Record<string, () => unknown>> = {
      "give up": () => page.locks.giveUp(page.slot),
      flock: () => page.flock(LockMode.READ, true),
      "lock bytes": () => page.lock(LockMode.WRITE, [20, 29]),
      "drop the ranges": () => page.locks.unlockRanges(page.slot, row),
    }
    const keeper = new LockKeeper(h.world.kernel, OTHER)
    const { mutex } = page.world.kernel
    const before = unlocked(h.world)
    const same = (what: string): void =>
      f.equal(what, differences(unlocked(h.world), before).join("; "), "")
    for (const [name, call] of Object.entries(calls)) {
      keeper.take()
      f.equal(`${name}: what it throws`, thrownBy(call), "LockTaken")
      keeper.drop()
      same(`${name}: changes while the lock was taken`)
      mutex.take()
      f.equal(`${name}: under the page's lock`, messageOf(call), HAS_LOCK)
      mutex.drop()
      same(`${name}: changes under the page's lock`)
    }
    requireRanges(h.world.kernel, page.slot, row, 1)
    page.locks.giveUp(page.slot)
    page.locks.unlockRanges(page.slot, row)
    requireRanges(h.world.kernel, page.slot, row, 0)
    const acquired = rival.lock(LockKind.PROCESS, LockMode.WRITE, [0, 9])
    f.equal("the rival can take the released range", acquired, 0)
    f.equal("the page sees the rival", page.lock(LockMode.WRITE, [0, 9]), -LockErrno.AGAIN)
    f.isWhole(h)
  },
  "names that are only on the disk are a reason to wait"(f) {
    const cold = new ColdPage()
    f.equal("the first look", cold.look(), BLOCK)
    f.equal("the question", cold.question, LoadState.ASKED)
    f.equal("a look before the answer", cold.look(), BLOCK)
    let answers = 0
    do cold.near.disk.serveLoads()
    while (++answers < 10 && cold.look() === BLOCK)
    f.isTrue("nearly all names are only on the disk", cold.forgotten > 2)
    f.equal("answers", answers, cold.forgotten)
    f.equal("a look afterwards", cold.look(), 0)
    f.equal("the question afterwards", cold.question, LoadState.NONE)
    f.isWhole(cold.h)
  },
  "names that the disk can't bring are an error, once for each question"(f) {
    const cold = new ColdPage()
    f.equal("the first look", cold.look(), BLOCK)
    cold.answer(-Errno.IO)
    f.equal("the look after the answer", cold.look(), -Errno.IO)
    f.equal("the question afterwards", cold.question, LoadState.NONE)
    f.equal("a new look", cold.look(), BLOCK)
    f.equal("its question", cold.question, LoadState.ASKED)
  },
  "the page asks nobody for a name that it would have to bring itself"(f) {
    const h = new Hand(false)
    const page = pageOf(h.world, pageProcess(h.world))
    h.world.root.awaitNames(BROUGHT)
    const { request } = Questions.prototype
    let asked = 0
    Questions.prototype.request = function (this: Questions, ...question) {
      if (++asked > FEW_QUESTIONS) throw new Error("the call asks without end")
      return request.apply(this, question)
    }
    try {
      const name = `${BROUGHT}/new`
      f.equal("a look", page.files.stat(name, true, newStat()), -Errno.NOENT)
      f.isTrue("a new file", page.open(name, Open.CREAT, true) >= 0)
      f.equal("a look at what is there", page.files.stat(name, true, newStat()), 0)
    } finally {
      Questions.prototype.request = request
    }
    f.equal("questions", asked, 2)
    f.isWhole(h)
  },
  // It goes away to wait, and makes the call from its start again. So the core counts for it.
  "the page asks for room and for a save only so often"(f) {
    /** Each answer is `errno` and helps nobody. The page looks once more before it comes, and that is no new question. */
    const asksOften = (
      what: string,
      cold: ColdPage,
      write: (bytes: number) => number | undefined,
      answer: (errno: number) => void,
    ): void => {
      const ended = (bytes: number, errno: number): readonly [answer?: number, asked?: number] => {
        for (let asked = 0; ; asked++) {
          const said = cold.step(() => write(bytes))
          if (said !== BLOCK || asked > 2 * ROOM_TRIES) return [said, asked]
          f.equal(
            `${what}, before the answer`,
            cold.step(() => write(bytes)),
            BLOCK,
          )
          answer(errno)
        }
      }
      for (const bytes of [BYTES_AT_ONCE, 3 * BYTES_AT_ONCE]) {
        const helpless = ended(bytes, 0)
        f.equal(`${what}: ${bytes} bytes`, helpless[0], -Errno.NOSPC)
        f.equal(`${what}: ${bytes} bytes: so often it asked`, helpless[1], ROOM_TRIES)
        const refused = ended(bytes, -Errno.IO)
        f.equal(`${what}: ${bytes} bytes that the disk refuses`, refused[0], -Errno.IO)
        f.equal(`${what}: ${bytes} bytes: it asked again`, refused[1], 1)
      }
      f.isWhole(cold.h)
    }
    /** Writes one page after the other until one has to wait or `isFull` says so, and answers what writes behind them. */
    const filled = (
      cold: ColdPage,
      isFull: () => boolean,
    ): ((bytes: number) => number | undefined) => {
      const { files } = cold.page
      const handle = cold.makes("/open/much")
      let end = 0
      const write = (bytes: number): number | undefined =>
        files.write(handle, new Uint8Array(bytes), end)
      while (!isFull() && cold.step(() => write(PAGE)) === PAGE) end += PAGE
      return write
    }
    // Nothing is saved, so the pages of the cache are soon used up.
    const full = new ColdPage()
    const intoCache = filled(full, () => false)
    f.equal("the question", full.question, LoadState.ASKED)
    full.answer(-Errno.IO)
    f.equal(
      "the page behind the last one",
      full.step(() => intoCache(PAGE)),
      -Errno.IO,
    )
    asksOften("room", full, intoCache, (errno) => full.answer(errno))
    // All files in memory have as many pages as they may have together, but for one.
    const spent = new ColdPage(FEW_PAGES)
    const intoMemory = filled(spent, () => spent.room <= 1)
    f.equal("room in memory", spent.room, 1)
    asksOften("a save", spent, intoMemory, (errno) => spent.answerSave(errno))
  },
  "the page asks once for a save, however often it looks"(f) {
    const cold = new ColdPage()
    const { files } = cold.page
    const { words } = cold
    const handle = cold.makes("/open/much")
    const write = (): number | undefined =>
      cold.step(() => files.write(handle, new Uint8Array(PAGE), 0))
    const waits = (what: string): void => {
      cold.fillUp()
      const before = words[Head.SYNC_WANT]!
      let looks = 0
      while (looks < 2 * ROOM_TRIES && write() === BLOCK) looks++
      f.equal(`${what}: looks`, looks, 2 * ROOM_TRIES)
      f.equal(`${what}: saves that it asked for`, words[Head.SYNC_WANT]! - before, 1)
    }
    waits("with room afterwards")
    cold.near.disk.commit()
    f.equal("the write", write(), PAGE)
    waits("with a disk that fails")
    words[Head.SYNC_ERRNO] = Errno.IO
    words[Head.SYNC_DONE] = words[Head.SYNC_WANT]!
    f.equal("the write that the disk fails", write(), -Errno.IO)
    words[Head.SYNC_ERRNO] = 0
    waits("once more")
    f.isWhole(cold.h)
  },
  async "a step of the page hears what the disk can't bring, whichever of its calls has asked"(f) {
    const cold = new ColdPage()
    const { files: rust, core } = cold.page
    const { kernel, at } = cold.h.world
    const files = pageFiles(kernel.memory, at, new LastCalls(0), rust)
    // Nobody has anything in these directories in use, so their names can leave.
    const [FIRST, DIRECTORY] = ["/home/u/pub/deep", "/home/u/pub/more"]
    const SECOND = `${DIRECTORY}/file`
    f.equal(
      "the directory",
      cold.brought(() => rust.mkdir(DIRECTORY, 0o755, { acts: ActsAs.Itself })),
      0,
    )
    rust.close(cold.makes(SECOND))
    cold.near.forget()
    let questions = 0
    /** Asks for the names above, and then for those in the directory. `errno` is what the disk says to that. */
    const look = (errno: number) => (): number => {
      const first = rust.stat(FIRST, false, newStat())!
      const result = first === 0 ? rust.stat(SECOND, false, newStat())! : first
      if (result !== BLOCK) return result
      questions++
      f.equal("requests in this step before the disk answers", core.asked, questions)
      if (first === BLOCK || errno === 0) cold.near.disk.serveLoads()
      else cold.answer(errno)
      return BLOCK
    }
    f.equal("the look that the disk fails", await files.patient(look(-Errno.IO)), -Errno.IO)
    f.isTrue("it had to ask for both", questions > 1)
    f.equal("the question afterwards", cold.question, LoadState.NONE)
    f.equal("how often it has asked, for the next step", core.asked, 0)
    questions = 0
    f.equal("the next look", await files.patient(look(0)), 0)
    f.isWhole(cold.h)
  },
  "a question that somebody with the lock kept from waiting is answered too"(f) {
    const cold = new ColdPage()
    const keeper = new LockKeeper(cold.h.world.kernel, OTHER)
    keeper.take()
    let error: unknown
    try {
      cold.look()
    } catch (thrown) {
      error = thrown
    }
    keeper.drop()
    f.equal("what it throws", (error as Error | undefined)?.constructor.name, "LockTaken")
    f.equal("the question", cold.question, LoadState.ASKED)
    cold.answer(-Errno.IO)
    f.equal("the look after the answer", cold.look(), -Errno.IO)
    f.equal("the question afterwards", cold.question, LoadState.NONE)
  },
  "two processes of the page have files of their own"(f) {
    const h = new Hand(false)
    const slots = USERS.slice(0, 2).map((user) => pageProcess(h.world, user))
    const world = newWorker(h.world.kernel.memory, h.world.at, PAGE_OWNER, h.world.tasks)
    const [root, user] = slots.map((slot) => new Page(world, slot))
    f.equal("root opens", root!.open("/etc/shadow"), 0)
    f.equal("the user opens", user!.open("/etc/shadow"), -Errno.ACCES)
    f.equal("the user's descriptor", user!.open("/etc/passwd"), 0)
    f.equal("root reads", root!.read(0), 10)
    f.equal("the user reads", user!.read(0), 100)
    f.isWhole(h)
  },
}

stopClock()
await chooseCore(process.env.LAB_CORE, coreFile)
if (NEEDS_STEPS.size !== 6 || Array.from(NEEDS_STEPS).some((name) => !Object.hasOwn(cases, name)))
  throw new Error("only the six named interruption cases can be left out")
await runCases(cases, (name) => NEEDS_STEPS.has(name) && !answering.isStepped)
