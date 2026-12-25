/**
 * What the page asks the core in Rust, for a process of its own: the same answers as from TypeScript, the page stopped at every
 * step and somebody else goes on, the same with the page itself going on, and calls that would have to wait. In a process of its
 * own: `LAB_CORE=rust-checked bun packages/waffle/tests/kernel/core/page.ts [CASE...]`.
 */
import { Hand } from "../../../../../lab/combined/core/cases.ts"
import { isWake, type Stop, tryAll } from "../../../../../lab/combined/core/stops.ts"
import { BLOCK, Stat } from "../../../kernel/abi/calls.ts"
import { Open } from "../../../kernel/abi/wire.ts"
import type { RustCore } from "../../../kernel/core/core.ts"
import { ActsAs } from "../../../kernel/core/shared-numbers.ts"
import {
  BYTES_AT_ONCE,
  FROM_ROOT,
  PAGE_ITSELF,
  type PageCalls,
  PageCore,
} from "../../../kernel/core/page.ts"
import { FilesInRust } from "../../../kernel/core/files-in-rust.ts"
import { LocksInRust } from "../../../kernel/core/locks-in-rust.ts"
import { addedTo } from "../../../kernel/core-install.ts"
import { CONSOLE_TERMINAL } from "../../../kernel/devices/number.ts"
import { TerminalsInRust } from "../../../kernel/core/terminals-in-rust.ts"
import { FOLLOW } from "../../../kernel/core-ts/combined/core/five.ts"
import { FD_CLOEXEC, Kept } from "../../../kernel/core-ts/combined/kernel/layout.ts"
import { FIRST_PROCESS_LOAD } from "../../../kernel/core-ts/combined/kernel/memory.ts"
import { Master } from "../../../kernel/core-ts/terminals/kernel/tty.ts"
import { COLD_MAP } from "../../../kernel/core-ts/files/src/shared/layout.ts"
import { Steps } from "../../../kernel/page/own/files/steps.ts"
import { LastCalls } from "../../../kernel/page/own/last-calls.ts"
import { PageFiles } from "../../../kernel/page/page-files.ts"
import {
  Access,
  Errno,
  FileType,
  G,
  Head,
  I as Pipe,
  InodeField,
  leftInMemory,
  LoadField,
  LoadState,
  LOCK_WAITERS,
  LockErrno,
  LockKind,
  LockMode,
  MAX_TERMINALS,
  newStat,
  NO_END,
  OpenFlag,
  P,
  PAGE_OWNER,
  PIPE_BASE,
  PIPE_BUF,
  ROOM_TRIES,
  ROOT_INO,
  type StoreStat,
  T,
  Task,
  TERMINAL_BASE,
  THREAD_OVER,
} from "../core.ts"
import {
  answering,
  AT_CWD,
  broken,
  copyOf,
  differences,
  LONG,
  newWorker,
  OTHER,
  restore,
  stopClock,
  tablesOf,
  USERS,
  type User,
  type World,
  worldOn,
} from "../world.ts"
import { NearDisk } from "../late/near-disk.ts"
import { coreFile } from "./files.ts"
import { type Case, runCases } from "./findings.ts"
import { childOf, thread } from "./relatives.ts"
import { chooseCore } from "./version.ts"
import { terminalsOf } from "./with-terminals.ts"

/** More calls of a program that the page can make. */
interface Calls extends PageCalls {
  readonly runtime_proc: { pipe2(out: number, flags: number): number }
  readonly wasi_snapshot_preview1: PageCalls["wasi_snapshot_preview1"] & {
    fd_read(fd: number, pieces: number, count: number, out: number): number
    fd_write(fd: number, pieces: number, count: number, out: number): number
  }
}
const [RIGHT_READ, RIGHT_WRITE] = [0x2n, 0x40n]
const MODE = 0o644
/** The number of the first terminal that somebody makes. */
const FIRST = 0
const [ROWS, COLUMNS] = [24, 80] as const
/** Where the list of a `read` or `write` is, behind the count or descriptor that a call answers. */
const LIST = 16

const fail = (error: unknown): never => {
  throw error
}
/** With the instance that this world has already, which can be stopped at every step. */
const coreOf = ({ kernel }: World): PageCore => {
  const core = kernel.core as RustCore
  return new PageCore(kernel, core.modules, fail, () => core)
}

/** The page of a world, with one process. */
class Page {
  readonly core: PageCore
  readonly files: FilesInRust
  readonly terminals: TerminalsInRust
  readonly locks: LocksInRust
  constructor(
    readonly world: World,
    readonly slot: number,
  ) {
    const { kernel, files } = world
    kernel.mutex.mayPark = files.lock.mayPark = false
    this.core = coreOf(world)
    this.files = new FilesInRust(this.core, slot)
    this.terminals = new TerminalsInRust(this.core, terminalsOf(kernel))
    this.locks = new LocksInRust(this.core)
  }
  /** What a call has put out, or an errno below zero. `undefined` when it is for TypeScript. */
  private ask(call: (calls: Calls) => number): number | undefined {
    const errno = this.core.make(this.slot, call as (calls: PageCalls) => number)
    if (errno === undefined || errno === BLOCK) return errno
    return errno === 0 ? this.core.view.getInt32(this.core.answer, true) : -errno
  }
  private make(call: (calls: Calls) => number): number {
    const answer = this.ask(call)
    if (answer === undefined) throw new Error("not in Rust")
    return answer
  }
  open(path: string, flags = 0, writes = false): number {
    const fd = this.openIfItMay(path, flags, writes)
    if (fd === undefined) throw new Error("not in Rust")
    return fd
  }
  openIfItMay(path: string, flags: number, writes: boolean): number | undefined {
    const { core } = this
    const bytes = core.putPath(path)
    const rights = writes ? RIGHT_READ | RIGHT_WRITE : RIGHT_READ
    return this.ask(({ runtime_fs }) =>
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
  /** The last end of a pipe is for TypeScript. */
  close(fd: number): number {
    const { core, slot } = this
    const errno = core.make(slot, (calls) => (calls as Calls).wasi_snapshot_preview1.fd_close(fd))
    return errno === undefined ? this.world.kernel.close(slot, fd) : -errno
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
    if (!this.terminals.drain(this.slot, FIRST, pieces, () => {})) throw new Error("not in Rust")
    return pieces.map((piece) => new TextDecoder().decode(piece))
  }
  flock(mode: LockMode, mayWait = false): number | undefined {
    const request = { kind: LockKind.FLOCK, mode, start: 0, end: NO_END }
    return this.locks.change(this.slot, 0, request, mayWait)
  }
  lock(mode: LockMode, [start, end]: Range, mayWait = false): number | undefined {
    const request = { kind: LockKind.PROCESS, mode, start, end }
    return this.locks.change(this.slot, 0, request, mayWait)
  }
  /** The bytes of the last `read`. */
  got(bytes: number): Uint8Array {
    const { data } = this.core
    return this.core.bytes.slice(data, data + bytes)
  }
}
/** A process of the page, as the page makes one for each user that it acts for. */
function pageProcess({ kernel }: World, { uid, gid }: User = USERS[0]!): number {
  const slot = kernel.createHost(PAGE_OWNER)
  if (slot < 0) throw new Error(`no row: ${slot}`)
  kernel.setProc(slot, P.Uid, uid)
  kernel.setProc(slot, P.Gid, gid)
  return slot
}
/** The page's objects on the tables of `world`. `step` runs at every step of what they do. */
const pageOf = (world: World, slot: number, step?: () => void): Page =>
  new Page(newWorker(world.kernel.memory, world.at, PAGE_OWNER, world.tasks, step), slot)

type Range = readonly [start: number, end: number]
const [LOCKED, ALL_BYTES] = ["/open/a", [0, NO_END] as const]
/** The first descriptor of a process is this file, so that it can have locks there. */
const openLocked = (page: Page): number => page.open(LOCKED, 0, true)
/** A process of another Worker, which has that file open and wants locks there too. */
class Rival {
  private readonly slot: number
  private readonly file: number
  constructor(private readonly h: Hand) {
    const { kernel } = h.other
    this.slot = kernel.createHost(OTHER)
    h.other.actFor(this.slot)
    const task = new Task(this.slot, kernel.proc(this.slot, P.Pid), this.slot)
    const fd = h.other.open(task, AT_CWD, LOCKED, true, 0, Access.Read | Access.Write, 0, 0)
    if (fd !== 0) throw new Error(`the rival can't open the file: ${fd}`)
    this.file = kernel.file(this.slot, fd)
  }
  lock(kind: LockKind, mode: LockMode, [start, end]: Range, mayWait = false): number {
    const request = { kind, inode: this.h.look(LOCKED).ino, mode, start, end }
    const { locks } = addedTo(this.h.other.kernel)
    return locks.change(this.slot, this.file, request, mayWait)
  }
  waitsForAll(): number {
    return this.lock(LockKind.PROCESS, LockMode.WRITE, ALL_BYTES, true)
  }
}

const NAMED_PIPE = "/open/fifo"
const LONGEST = `/${"d/".repeat(2047)}`
const TOO_LONG = `${LONGEST.slice(0, 4095)}d`
/** What Rust leaves to TypeScript. */
const FOR_TYPESCRIPT: readonly string[] = [TOO_LONG]
const PATHS: readonly string[] = [
  "/",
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
const FACTS = ["ino", "volume", "type", "mode", "uid", "gid", "nlink", "size"] as const
const TIME_WORDS = 6
const factsOf = (stat: StoreStat): string =>
  FACTS.map((name) => `${name} ${stat[name]}`)
    .concat(stat.times.slice(0, TIME_WORDS).join(" "))
    .join(", ")

/** Everything that the page calls here, with the process in the last row that was made for it. */
let slot = 0
const makeSlot = (h: Hand): void => void (slot = pageProcess(h.world))
const onPage =
  (act: (page: Page) => unknown) =>
  (h: Hand): unknown =>
    act(new Page(h.world, slot))
/** What `prepare` does goes over another set of the page's objects, which is not stopped. */
const before =
  (act: (page: Page) => unknown) =>
  (h: Hand): void => {
    makeSlot(h)
    act(pageOf(h.world, slot))
  }
/** A process with a file that only TypeScript can close, and it ends where somebody sends it a signal: its first thread has left. */
function leavesFirst(h: Hand): void {
  const { kernel, seat } = h.world
  const child = childOf(h, h.task)
  const { proc } = seat
  seat.proc = child
  h.open("/open/a")
  seat.proc = proc
  h.unlink("/open/a")
  thread(h, child, false)
  kernel.end(child.slot, THREAD_OVER)
}
/** The page has one, and a descriptor for the side of programs. */
function withTerminal(page: Page): void {
  page.makeTerminal()
  page.openTerminal()
}
const stops: Readonly<Record<string, Stop>> = {
  stat: {
    prepare: makeSlot,
    call: onPage((page) => page.files.stat("/homel/file", true, newStat())),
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
  "make a terminal": { prepare: makeSlot, call: onPage((page) => page.makeTerminal()) },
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
      new Rival(h).lock(LockKind.FLOCK, LockMode.WRITE, ALL_BYTES)
      before(openLocked)(h)
    },
    call: onPage((page) => page.flock(LockMode.WRITE, true)),
  },
  "give up a wait for a lock": {
    prepare: (h) => {
      new Rival(h).lock(LockKind.PROCESS, LockMode.WRITE, ALL_BYTES)
      before((page) => {
        openLocked(page)
        page.lock(LockMode.WRITE, [5, 9], true)
      })(h)
    },
    call: onPage((page) => page.locks.giveUp(slot)),
  },
  "lock bytes in the middle of others": {
    prepare: before((page) => {
      openLocked(page)
      page.lock(LockMode.READ, [0, 99])
    }),
    call: onPage((page) => page.lock(LockMode.WRITE, [30, 39])),
  },
  "drop the ranges of a file": {
    prepare: (h) => {
      before((page) => {
        openLocked(page)
        for (const start of [0, 20]) page.lock(LockMode.READ, [start, start + 9])
      })(h)
      new Rival(h).waitsForAll()
    },
    call: (h) => onPage((page) => page.locks.unlockRanges(slot, h.look(LOCKED).ino))(h),
    wakes: true,
  },
  "close a file with locks": {
    prepare: (h) => {
      before((page) => {
        openLocked(page)
        page.flock(LockMode.WRITE)
        page.lock(LockMode.READ, [0, 9])
      })(h)
      new Rival(h).waitsForAll()
    },
    call: onPage((page) => page.locks.close(slot, 0)),
    wakes: true,
    several: true,
  },
}

/** These stop a call in the middle, which only the build for tests can. */
const NEEDS_STEPS = new Set([
  "another one goes on where the page stopped",
  "the page goes on where its call was cut off",
  "a write that finds the lock taken after a part says how much went in",
  "a write whose descriptor goes after a part says how much went in",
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
    const [notOld, notDone] = [old, done].map((tables) =>
      differences(live, tables, true).filter((text) => !wakes || !isWake(text)),
    )
    const isWhole = several || notOld!.length === 0 || notDone!.length === 0
    if (!isWhole)
      equal(`the change after step ${steps}`, notOld!.concat("or", notDone!).join("; "), "")
    // Of a process that has no such descriptor, so it only needs the lock.
    equal(`the next call after step ${steps}`, page.close(50), -Errno.BADF)
  }
}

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
  constructor(most?: number) {
    const disks: NearDisk[] = []
    const world = worldOn(
      (memory, at) => void disks.push(new NearDisk(memory, at, false, undefined, most)),
    )
    this.near = disks[0]!
    this.h = new Hand(false).with(world)
    this.other = newWorker(world.kernel.memory, world.at, OTHER, world.tasks)
    this.page = pageOf(world, pageProcess(world))
    const row = FIRST_PROCESS_LOAD + this.page.slot
    this.state = Head.LOADS + row * LoadField.WORDS + LoadField.STATE
    const { files } = world
    files.actFor(0, 0)
    const rows = ["/", "/home", "/home/u", "/home/u/pub"].map((path) => {
      const stat = newStat()
      files.stat(ROOT_INO, path, true, stat)
      return files.at.inode + stat.row * InodeField.WORDS
    })
    this.near.forget()
    // Whatever is below the first one is gone with its names.
    const first = rows.findIndex((row) => files.w[row + InodeField.ABSENT] !== 0)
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
    return this.h.world.files.w
  }
  get question(): number {
    return this.words[this.state]!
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
}

/** How many processes there are. */
const processesOf = ({ kernel, at }: World): number =>
  Array.from({ length: at.processes }, (_, slot) => kernel.proc(slot, P.State)).filter(
    (state) => state !== 0,
  ).length

const PAGE = 4096
/** For all files of a system that saves nothing. */
const FEW_PAGES = 100
const [NAME, OF_SYSTEM] = ["/open/a", "/etc/shadow"]
/** One of `USERS`, who may change what is in `/open`. */
const STRANGER = 3

/**
 * The page empties a file in one hold of the lock, as root. As soon as the lock is free after the page's look at the name, a program
 * puts a link to a file of the system there. Answers how many bytes that one has in the end, and how often this happened.
 */
async function emptyWhileSomebodySwaps(
  h: Hand,
  empty: (page: Page, files: PageFiles) => number,
): Promise<{ bytes: number; swaps: number }> {
  const { memory } = h.world.kernel
  const page = pageOf(h.world, PAGE_ITSELF)
  const { kernel } = page.world
  const files = new PageFiles(memory, h.world.at, new LastCalls(0), page.files)
  const steps = new Steps(files)
  let hasLooked = false
  let swaps = 0
  const swap = (): void => {
    if (!hasLooked) return
    hasLooked = false
    swaps++
    h.as(STRANGER)
    h.other.actFor(h.task.slot)
    h.other.unlink(h.task, AT_CWD, NAME)
    h.other.symlink(h.task, OF_SYSTEM, AT_CWD, NAME)
  }
  kernel.mutex.onDropped = files.lock.onDropped = swap
  const look = (): number => {
    const user = steps.rights.toChange(NAME)
    hasLooked = true
    return user
  }
  files.close(await steps.inOneHold(look, () => empty(page, files)))
  const stat = newStat()
  h.world.files.actFor(0, 0)
  h.world.files.stat(ROOT_INO, OF_SYSTEM, true, stat)
  return { bytes: stat.size, swaps }
}

const cases: Readonly<Record<string, Case>> = {
  "stat says the same as TypeScript"(f) {
    const { world } = new Hand(false)
    world.files.actFor(0, 0)
    world.files.node(ROOT_INO, NAMED_PIPE, FileType.FIFO, 0o644, () => 0)
    const pages = USERS.map((user) => ({ user, page: pageOf(world, pageProcess(world, user)) }))
    // Without a process of its own a call is root's.
    pages.push({ user: { uid: 0, gid: 0 }, page: pageOf(world, PAGE_ITSELF) })
    const asked = pages.flatMap((asks) =>
      PATHS.flatMap((path) => [true, false].map((follow) => ({ ...asks, path, follow }))),
    )
    const elsewhere = new Set<string>()
    for (const { user, page, path, follow } of asked) {
      const [mine, theirs] = [newStat(), newStat()]
      world.files.actFor(user.uid, user.gid)
      const want = world.files.stat(ROOT_INO, path, follow, theirs)
      const got = page.files.stat(path, follow, mine)
      if (got === undefined) {
        elsewhere.add(path)
        continue
      }
      const what = `${path.slice(0, 40)} for ${user.uid}${follow ? "" : ", without links"}`
      f.equal(what, got, want)
      if (want === 0) f.equal(what, factsOf(mine), factsOf(theirs))
    }
    f.equal("paths for TypeScript", Array.from(elsewhere).join(), FOR_TYPESCRIPT.join())
  },
  async "while the page has the lock, nobody comes between its look and its change"(f) {
    const inTypeScript = (_: Page, files: PageFiles): number =>
      files.open(ROOT_INO, NAME, OpenFlag.WRITE | OpenFlag.TRUNC, 0)
    // As every call of the page is written that is in both languages.
    const inBoth = (page: Page, files: PageFiles): number =>
      page.openIfItMay(NAME, Open.TRUNC, true) ?? inTypeScript(page, files)
    for (const empty of [inTypeScript, inBoth]) {
      const h = new Hand(false)
      const { bytes, swaps } = await emptyWhileSomebodySwaps(h, empty)
      f.equal(`bytes in ${OF_SYSTEM}`, bytes, 10)
      f.equal("links that were put there", swaps, 1)
      f.isWhole(h)
    }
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
    const { calls, kernel } = h.world
    const slot = pageProcess(h.world)
    const task = new Task(slot, kernel.proc(slot, P.Pid), slot)
    f.equal("it begins", kernel.core?.settleIn(slot), 0)
    const kept = [0, 1, 2, 3, 4].map((fd) => calls.preopen(task, fd))
    f.equal("the names of its descriptors", kept.join(), ",,,/,")
    f.equal("where it works", calls.getcwd(task), "/")
    const [root, seen] = [new Stat(), new Stat()]
    f.equal("stat of the root", calls.stat(task, AT_CWD, "/", true, root), 0)
    f.equal("fstat", calls.fstat(task, 3, seen), 0)
    f.equal("the directory", seen.ino, root.ino)
    f.equal("a path from there", calls.stat(task, 3, "etc/passwd", true, seen), 0)
    f.equal(
      "a list",
      calls.list(task, 3, 0, () => true),
      0,
    )
    f.isWhole(h)
  },
  "without room for the page's process it is TypeScript that answers"(f) {
    const h = new Hand(false)
    const { kernel } = h.world
    while (kernel.createHost(PAGE_OWNER) >= 0);
    const files = new FilesInRust(coreOf(h.world))
    f.equal("a look", files.stat("/etc/passwd", true, newStat()), undefined)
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
    f.equal("what it knows", factsOf(stat), factsOf(newStat()))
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
  "another one goes on where the page stopped"(f) {
    const all = Object.entries(stops).flatMap(([name, stop]) =>
      [false, true].map((durable) => ({ name, stop, durable })),
    )
    for (const { name, stop, durable } of all) {
      const { steps, bad } = tryAll(name, { ...stop, worker: PAGE_OWNER }, durable)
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
    const { mutex } = h.other.kernel
    mutex.take()
    const before = copyOf(tablesOf(h.world))
    let error: unknown
    try {
      page.open("/open/fresh", Open.CREAT, true)
    } catch (thrown) {
      error = thrown
    }
    f.equal("what it throws", (error as Error | undefined)?.constructor.name, "LockTaken")
    // It says that somebody wants the lock.
    const tables = copyOf(tablesOf(h.world))
    tables.store[Head.LOCK]! &= ~LOCK_WAITERS
    f.equal("changes", differences(tables, before).join("; "), "")
    mutex.drop()
    f.equal("the descriptor", page.open("/open/fresh", Open.CREAT, true), 0)
    f.isWhole(h)
  },
  "a read of an empty pipe is made again when there is something"(f) {
    const h = new Hand(false)
    const { kernel } = h.world
    const page = pageOf(h.world, pageProcess(h.world))
    page.pipe()
    f.equal("the first read", page.read(0), BLOCK)
    const wakes = kernel.proc(page.slot, P.Wake)
    f.equal("the write", page.write(1, 100, 9), 100)
    f.isTrue("nobody woke the page", kernel.proc(page.slot, P.Wake) !== wakes)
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
    f.equal("signals", h.world.kernel.waitingSignals(page.slot), 0)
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
    const { mutex } = h.other.kernel
    // Between the two steps of the write below somebody else takes the lock.
    let before = -1
    const takeBetween = (): void => {
      if (before < 0 || words[PIPE_BASE + Pipe.Head] === before) return
      if (words[at.base + Head.LOCK] !== 0) return
      before = -1
      mutex.take()
    }
    const page = pageOf(h.world, pageProcess(h.world), takeBetween)
    page.pipe()
    let full = 0
    for (let count = 0; count !== BLOCK; count = page.write(1, PIPE_BUF)) full += count
    f.equal("a read", page.read(0, PIPE_BUF), PIPE_BUF)
    before = words[PIPE_BASE + Pipe.Head]!
    f.equal("the write", page.write(1, 2 * PIPE_BUF), PIPE_BUF)
    f.equal("who had the lock", mutex.holder, OTHER + 1)
    mutex.drop()
    let left = 0
    for (let count = 0; count !== BLOCK; count = page.read(0)) left += count
    f.equal("bytes in the pipe", left, full)
    f.isWhole(h)
  },
  "a write whose descriptor goes after a part says how much went in"(f) {
    const h = new Hand(false)
    const { words, at } = h.world
    // Between the two steps of the write below somebody closes the pipe. The rest is for TypeScript then.
    let before = -1
    const closeBetween = (): void => {
      if (before < 0 || words[PIPE_BASE + Pipe.Head] === before) return
      if (words[at.base + Head.LOCK] !== 0) return
      before = -1
      h.other.kernel.close(page.slot, 1)
    }
    const page = pageOf(h.world, pageProcess(h.world), closeBetween)
    page.pipe()
    while (page.write(1, PIPE_BUF) !== BLOCK);
    f.equal("a read", page.read(0, PIPE_BUF), PIPE_BUF)
    before = words[PIPE_BASE + Pipe.Head]!
    f.equal("the write", page.write(1, 2 * PIPE_BUF), PIPE_BUF)
    f.equal("the next one", page.close(1), -Errno.BADF)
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
  "a new terminal is the same as from TypeScript"(f) {
    for (const isUnseen of [false, true]) {
      const [mine, theirs] = [new Hand(false), new Hand(false)]
      pageOf(mine.world, PAGE_ITSELF).makeTerminal(isUnseen)
      const { kernel } = theirs.world
      const terminals = terminalsOf(kernel)
      kernel.update(() => terminals.createForPage(ROWS, COLUMNS, USERS[1]!.uid, isUnseen))
      const [got, want] = [mine, theirs].map(({ world }) =>
        world.words.slice(TERMINAL_BASE, TERMINAL_BASE + T.WORDS).join(),
      )
      f.equal(isUnseen ? "one that nobody sees" : "one for a person", got, want)
      f.isWhole(mine)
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
  "the rest of a terminal comes as from TypeScript, and then it is hung up"(f) {
    for (const bytes of [0, 1, BYTES_AT_ONCE - 1, BYTES_AT_ONCE, 2 * BYTES_AT_ONCE + 1]) {
      const [mine, theirs] = [new Hand(false), new Hand(false)]
      const pages = [mine, theirs].map((h) => pageOf(h.world, pageProcess(h.world)))
      for (const page of pages) {
        withTerminal(page)
        for (let left = bytes; left > 0; left -= BYTES_AT_ONCE)
          page.write(0, Math.min(left, BYTES_AT_ONCE), 0x61)
      }
      const pieces = pages[0]!.drain()
      f.equal(`${bytes} bytes`, pieces.join(""), "a".repeat(bytes))
      f.equal("the pieces", pieces.length, Math.floor(bytes / BYTES_AT_ONCE) + 1)
      const { kernel } = pages[1]!.world
      const terminals = terminalsOf(kernel)
      kernel.update(() => {
        terminals.line(FIRST).takeOutput(new Uint8Array(BYTES_AT_ONCE * 4))
        terminals.hangUp(FIRST)
      })
      const [got, want] = [mine, theirs].map(({ world }) =>
        world.words.slice(TERMINAL_BASE, TERMINAL_BASE + T.WORDS).join(),
      )
      f.equal(`the terminal after ${bytes} bytes`, got, want)
      f.equal("a write afterwards", pages[0]!.write(0, 1), -Errno.IO)
      f.equal("a read afterwards", pages[0]!.read(0), 0)
      f.isWhole(mine)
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
    const size = [T.Rows, T.Columns].map((word) => terminalsOf(h.world.kernel).get(FIRST, word))
    f.equal("the size", size.join(), "50,132")
    terminals.askEnd(FIRST)
    f.equal("a read at the end", page.read(0), 0)
    f.equal("a write at the end", page.write(0, 1), -Errno.IO)
    f.equal("the last side", page.close(0), 0)
    f.isTrue("somebody has it still", !terminalsOf(h.world.kernel).isOpen(FIRST))
    f.isWhole(h)
  },
  "keys that are typed while somebody has the lock are not typed twice"(f) {
    const h = new Hand(false)
    const page = pageOf(h.world, pageProcess(h.world))
    withTerminal(page)
    const { mutex } = h.other.kernel
    mutex.take()
    f.equal("typed", page.type("x\r"), 2)
    f.equal("the echo before anybody has looked after it", page.look(), "")
    mutex.drop()
    f.equal("the echo afterwards", page.look(), "x\r\n")
    f.equal("the line", page.read(0), 2)
    f.equal("the next one", page.read(0), BLOCK)
    f.isWhole(h)
  },
  "keys that TypeScript has to look after are not typed twice either"(f) {
    const h = new Hand(false)
    const page = pageOf(h.world, pageProcess(h.world))
    withTerminal(page)
    leavesFirst(h)
    const { mutex } = h.other.kernel
    const core = page.core.ready!
    const { around } = core
    // Somebody takes the lock right after Rust has said that this is for TypeScript.
    const taking =
      (act: () => void): (() => void) =>
      () => {
        mutex.take()
        act()
      }
    core.around = {
      at: around.at,
      worker: around.worker,
      mutex: { onDropped: taking(() => around.mutex.onDropped?.()) },
      parkedAt: around.parkedAt,
      awaitLock: taking(() => around.awaitLock()),
    }
    f.equal("typed", page.type("x\r"), 2)
    f.equal("who has the lock", mutex.holder, OTHER + 1)
    core.around = around
    mutex.drop()
    f.equal("the echo", page.look(), "x\r\n")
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
    const { kernel } = h.world
    const page = pageOf(h.world, pageProcess(h.world))
    const terminals = terminalsOf(kernel)
    const ofPrograms = Array.from({ length: MAX_TERMINALS }, () =>
      kernel.update(() => terminals.create(Master.PROGRAM, ROWS, COLUMNS)),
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
    const { mutex } = h.other.kernel
    mutex.take()
    const keys = `${"x".repeat(99)}\r`.repeat(100)
    let sent = 0
    for (let count = -1; count !== 0; sent += count) count = page.type(keys.slice(sent % 100))
    f.isTrue(`all of it: ${sent}`, sent > 0 && sent < 100_000)
    mutex.drop()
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
    const { kernel } = h.world
    const page = pageOf(h.world, pageProcess(h.world))
    const rival = new Rival(h)
    const wakes = (): number => kernel.proc(page.slot, P.Wake)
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
      const before = wakes()
      rival.lock(kind, LockMode.NONE, ALL_BYTES)
      f.isTrue(`${kind}: nobody woke the page`, wakes() !== before)
      f.equal(`${kind}: the second try`, ask(true), 0)
      f.equal(`${kind}: the other one`, rival.lock(kind, LockMode.READ, [9, 9]), -LockErrno.AGAIN)
    }
    f.isWhole(h)
  },
  "the page's locks wait until the tables are free, and are for TypeScript under its own lock"(f) {
    const h = new Hand(false)
    const page = pageOf(h.world, pageProcess(h.world))
    const { ino } = h.look(LOCKED)
    openLocked(page)
    page.lock(LockMode.WRITE, [0, 9])
    new Rival(h).lock(LockKind.PROCESS, LockMode.WRITE, [50, 59])
    f.equal("the wait", page.lock(LockMode.WRITE, [40, 50], true), BLOCK)
    const calls: Readonly<Record<string, () => unknown>> = {
      "give up": () => page.locks.giveUp(page.slot),
      flock: () => page.flock(LockMode.READ, true),
      "lock bytes": () => page.lock(LockMode.WRITE, [20, 29]),
      "drop the ranges": () => page.locks.unlockRanges(page.slot, ino),
      close: () => page.locks.close(page.slot, 0),
    }
    const { mutex } = h.other.kernel
    const before = copyOf(tablesOf(h.world))
    const same = (what: string): void => {
      const tables = copyOf(tablesOf(h.world))
      // It says that somebody wants the lock.
      tables.store[Head.LOCK]! &= ~LOCK_WAITERS
      f.equal(what, differences(tables, before).join("; "), "")
    }
    for (const [name, call] of Object.entries(calls)) {
      mutex.take()
      let error: unknown
      try {
        call()
      } catch (thrown) {
        error = thrown
      }
      f.equal(
        `${name}: what it throws`,
        (error as Error | undefined)?.constructor.name,
        "LockTaken",
      )
      mutex.drop()
      same(`${name}: changes while the lock was taken`)
      const { kernel } = page.world
      f.equal(`${name}: under the page's lock`, kernel.update(call), undefined)
      same(`${name}: changes under the page's lock`)
    }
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
  // It goes away to wait, and makes the call from its start again. So the core counts for it.
  "the page asks for room only so often"(f) {
    const cold = new ColdPage(FEW_PAGES)
    const { files } = cold.page
    const handle = cold.makes("/open/much")
    let end = 0
    for (; leftInMemory(cold.words) > 1; end += PAGE) {
      const count = cold.brought(() => files.write(handle, new Uint8Array(PAGE), end))
      if (count !== PAGE) throw new Error(`No room after ${end} bytes: ${count}`)
    }
    /** Each answer is `errno`, and saves nothing. The page looks once more before it comes, and that is no new question. */
    const write = (bytes: number, errno: number): { answer: number | undefined; asked: number } => {
      const from = new Uint8Array(bytes)
      const again = (): number | undefined => cold.step(() => files.write(handle, from, end))
      for (let asked = 0; ; asked++) {
        const answer = again()
        if (answer !== BLOCK || asked > 2 * ROOM_TRIES) return { answer, asked }
        f.equal(`${bytes} bytes, before the answer`, again(), BLOCK)
        cold.answer(errno)
      }
    }
    for (const bytes of [BYTES_AT_ONCE, 3 * BYTES_AT_ONCE]) {
      const helpless = write(bytes, 0)
      f.equal(`${bytes} bytes`, helpless.answer, -Errno.NOSPC)
      f.equal(`${bytes} bytes: so often it asked`, helpless.asked, ROOM_TRIES)
      const refused = write(bytes, -Errno.IO)
      f.equal(`${bytes} bytes that the disk refuses`, refused.answer, -Errno.IO)
      f.equal(`${bytes} bytes: it asked again`, refused.asked, 1)
    }
    f.isWhole(cold.h)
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
    /** Counts what `patient` hears of. */
    class Counting extends PageFiles {
      get asks(): number {
        return this.asked
      }
    }
    const cold = new ColdPage()
    const { files: rust, core } = cold.page
    const { kernel, at } = cold.h.world
    const files = new Counting(kernel.memory, at, new LastCalls(0), rust)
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
      if (first === BLOCK || errno === 0) cold.near.disk.serveLoads()
      else cold.answer(errno)
      return BLOCK
    }
    f.equal("the look that the disk fails", await files.patient(look(-Errno.IO)), -Errno.IO)
    f.isTrue("it had to ask for both", questions > 1)
    f.equal("questions that it knows of", files.asks, questions)
    f.equal("the question afterwards", cold.question, LoadState.NONE)
    f.equal("how often it has asked, for the next step", core.asked, 0)
    f.equal("the next look", await files.patient(look(0)), 0)
    f.isWhole(cold.h)
  },
  "a question that somebody with the lock kept from waiting is answered too"(f) {
    const cold = new ColdPage()
    const { mutex } = cold.other.kernel
    mutex.take()
    let error: unknown
    try {
      cold.look()
    } catch (thrown) {
      error = thrown
    }
    mutex.drop()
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
await runCases(cases, (name) => NEEDS_STEPS.has(name) && !answering.isStepped)
