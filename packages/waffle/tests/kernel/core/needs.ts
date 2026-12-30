/**
 * Calls that need something which only the disk has: names, pages, or room for more. Here is a real disk volume in the same Worker,
 * which answers where a program would sleep. In a process of its own:
 * `LAB_CORE=rust bun packages/waffle/tests/kernel/core/needs.ts [CASE...]`.
 */
import { expectProgramClosed } from "../program-files.ts"
import { programsFor } from "../../../kernel/worker/starting.ts"
import { act as applyAction, LibcOpen } from "../../../kernel/worker/task/spawn.ts"
import type { Task } from "../../../kernel/worker/task/task.ts"
import { handleOf as handleOfRow } from "../audit/files.ts"
import { BLOCK, type FileAction, FileActionKind } from "../../../kernel/abi/calls.ts"
import { HEAD_BYTES } from "../../../kernel/abi/exec-request.ts"
import { TypeFlag } from "../../../kernel/abi/socket-wire.ts"
import { Open, Whence, SignalMode } from "../../../kernel/abi/wire.ts"
import { NO_ADAPTER } from "../../../kernel/late/adapted.ts"
import { MemoryBudget } from "../../../kernel/worker/instances/memory-budget.ts"
import { ProgramFile, StoredContents } from "../../../kernel/worker/program-file.ts"
import { ending } from "../apps/one-file/programs.ts"
import { HostCalls } from "../../../kernel/core/host-calls.ts"
import { ActsAs, Answer } from "../../../kernel/core/shared-numbers.ts"
import { FIRST_PROCESS_LOAD, type Sizes } from "../../../kernel/tables/memory.ts"
import {
  DiskState,
  LOAD_ROOM,
  WRITE_PAGES,
  END,
  FileState,
  FIRST_VOLUME,
  HandleField,
  Head,
  InodeField as Inode,
  LoadField,
  LoadState,
  MountField,
  STEP_PAGES,
} from "../../../kernel/tables/store.ts"
import { mountRow } from "../../../kernel/tables/mounts.ts"
import { Domain, SocketType } from "../../../kernel/tables/sockets.ts"
import { Hand } from "../../../../../lab/combined/core/cases.ts"
import { MemoryFile } from "../../store/memory-file.ts"
import { Flag } from "../../../kernel/tables/events.ts"
import { WatchProgram } from "./watching-program.ts"
import { Bit, Change } from "../../../kernel/tables/watches.ts"
import {
  DISK_OWNER,
  Errno,
  P,
  PROC_BASE,
  Signal,
  THREAD_OVER,
} from "../../../kernel/tables/layout.ts"
import { failForGood, loseDisk } from "../core.ts"
import type { ProgramFacts } from "../../../kernel/worker/task/program-facts.ts"
import { Unfinished } from "../../../kernel/worker/task/unfinished.ts"
import { OpenFlag } from "../../../kernel/tables/files.ts"
import { queueClose } from "./queued-close.ts"
import { OwnPage } from "./own-page.ts"
import { NearDisk } from "../late/near-disk.ts"
import { AT_CWD, newWorker, stopClock, WORKER, worldOn } from "../world.ts"
import { Core, coreNamed } from "./builds.ts"
import { CheckedCore, TimedCore } from "./checked.ts"
import { positionAt } from "./file-lookups.ts"
import { coreFile } from "./files.ts"
import { type Cases, fileRow, type Findings, hearOf, isInRust, runCases } from "./findings.ts"
import {
  access,
  bytesOf,
  chdir,
  chmod,
  fchdir,
  fill,
  fillAt,
  fstat,
  identityOf,
  link,
  list,
  makeFarApart,
  mkdir,
  mkfifo,
  moved,
  net,
  netWith,
  newMemfd,
  open,
  Rights,
  parking,
  placeOf,
  read,
  readAt,
  readlink,
  rename,
  resize,
  rmdir,
  save,
  saveAll,
  seek,
  setTimes,
  startsAt,
  stat,
  symlink,
  toldOf,
  truncate,
  unlink,
} from "./programs.ts"
import { BUFFER, OUT, Program } from "./program.ts"
import { childOf, secondThread } from "./relatives.ts"
import { askDisk, DiskLoss, readsFromDisk } from "./disk-loss.ts"
import { ADDRESS, inet, LENGTH, putAddress, unix } from "./socket-steps.ts"
import { Talker } from "./talker.ts"
import { chooseCore } from "./version.ts"

const chosen = coreNamed(process.env.LAB_CORE)
const PAGE_BYTES = 4096
const WASM_PAGE = 65_536
const FEW_BYTES = 100
/** More than one step of a call waits for room. */
const MANY_WAITS = 65
/** A call never asks so often. */
const MOST_PARKS = 5000
/** For all files of a system that saves nothing. */
const FEW_PAGES = 100
/**
 * How many pages may still come where nothing is saved. What the disk Worker has kept and what it has not taken yet have their room
 * already.
 */
function pagesWithRoom(words: Int32Array): number {
  const row = mountRow(FIRST_VOLUME)
  const kept = words[Head.DISK_BLOCKS]! - words[Head.DISK_FREE]!
  const left = words[row + MountField.LIMIT]! - words[row + MountField.PAGES]!
  return left - kept - words[Head.DIRTY_PAGE_COUNT]!
}
/** What a program's dispatcher answers after a handler. */
const RAN = 1
/** A descriptor that no other has in these cases. */
const NUMBER = 7
/** Two more, for listeners. */
const DOORS = 20
const LONGEST_NAME = 64
/** What somebody can hear of a file. */
const ALL_CHANGES = 0xfff
/** For a call that would sleep and never come back. */
const NO_ANSWER = -1

/** A file that the browser can no longer read. */
class BadFile extends MemoryFile {
  isBad = false
  override read(into: Uint8Array, place: { at: number }): number {
    if (this.isBad) throw new Error("this place cannot be read")
    return super.read(into, place)
  }
}
/** A small system whose files are on a disk. It forgets everything that it can before each call that is tried. */
class Cold {
  readonly file = new BadFile()
  readonly h: Hand
  readonly near: NearDisk
  /** How often the last call slept. */
  parks = 0
  private isLost = false
  constructor(
    private readonly f: Findings,
    sizes?: Sizes,
    most?: number,
  ) {
    const disks: NearDisk[] = []
    const world = worldOn((memory, at) => {
      disks.push(new NearDisk(memory, at, false, this.file, most, most !== undefined))
    }, sizes)
    this.near = disks[0]!
    this.h = new Hand(false).with(world)
  }
  get question(): number {
    return Head.LOADS + (FIRST_PROCESS_LOAD + this.h.task.slot) * LoadField.WORDS
  }
  get words(): Int32Array {
    return this.h.world.store
  }
  /** What the disk does when it is woken. */
  serve(): void {
    const { disk } = this.near
    disk.serveLoads()
    if (this.isToSave) disk.commit()
  }
  get isAsked(): boolean {
    return this.words[this.question + LoadField.STATE] === LoadState.ASKED
  }
  /** Something waits for the disk Worker to save everything. */
  get isToSave(): boolean {
    return this.words[Head.SYNC_WANT] !== this.words[Head.SYNC_DONE]
  }
  /** The disk Worker is gone, as the page finds out. */
  lose(): void {
    const { at, wakes } = this.h.world
    this.isLost = true
    loseDisk(this.words, at, DISK_OWNER + 1)
    wakes.diskAnswered()
  }
  /** From now on the disk has no room for more. `isNews`: something has changed since it found that out. */
  fillUp(isNews: boolean): void {
    const { words } = this
    this.near.disk.commit()
    words[Head.FULL] = Errno.NOSPC
    words[Head.FULL_AT] = words[Head.CHANGES]! - Number(isNews)
  }
  /** The previous Worker stopped after publishing the request but before waking the disk. */
  leaveAsked(inode: number): void {
    const { words, question } = this
    words[question + LoadField.INODE] = inode
    words[question + LoadField.FIRST] = 0
    words[question + LoadField.COUNT] = 1
    words[question + LoadField.STATE] = LoadState.ASKED
  }
  /** An answer to the question of the program, without anything behind it. */
  answer(errno = 0): void {
    const { words, question } = this
    this.f.isTrue("the program has a question", this.isAsked)
    words[question + LoadField.ERRNO] = errno
    words[question + LoadField.STATE] = LoadState.DONE
    this.h.world.wakes.diskAnswered()
  }
  look(path: string): ReturnType<Hand["look"]> {
    this.f.equal(
      `stat ${path}`,
      this.try((h) => stat(h, path)),
      0,
    )
    return this.h.look(path)
  }
  /** What a call answers, when `park` runs wherever it would sleep. */
  try(call: (h: Hand) => number, park = (): void => this.serve()): number {
    this.parks = 0
    const { words } = this
    const woken = words[Head.DISK_WAKE]
    parking.park = () => {
      if (++this.parks > MOST_PARKS) throw new Error("it asks for ever")
      this.f.isTrue("it waits for nothing", this.isAsked || this.isToSave)
      this.f.isTrue("nobody will answer it", !this.isLost)
      this.f.isTrue("nobody has woken the disk Worker", words[Head.DISK_WAKE] !== woken)
      park()
    }
    try {
      return call(this.h)
    } finally {
      parking.park = undefined
    }
  }
  gives(what: string, call: (h: Hand) => number, want: number, park?: () => void): void {
    const { f, h } = this
    f.equal(what, this.try(call, park), want)
    const kept = h.world.kernel.words[PROC_BASE + h.task.slot * P.WORDS + P.Uses]
    f.equal(`${what}: the open file that it still keeps`, kept, 0)
  }
  /** The same with nothing in memory that can leave it. The call has to wait for that, and has to be made in Rust all the same. */
  cold(what: string, call: (h: Hand) => number, want: number, park?: () => void): void {
    const { f, h } = this
    const { core } = h.world.kernel
    this.near.forget()
    if (core instanceof CheckedCore) core.tally.clear()
    this.gives(what, call, want, park)
    f.isTrue(`${what}: it waited for nothing`, this.parks > 0)
    // TypeScript takes that away when the program makes its next call.
    if (chosen !== Core.TYPESCRIPT)
      f.equal(`${what}: the question that is left`, this.words[this.question + LoadField.STATE], 0)
    if (!(core instanceof CheckedCore)) return
    const missed = Object.entries(core.tally.calls).filter(([, { missed }]) => missed > 0)
    f.equal(`${what}: went on in TypeScript`, missed.map(([name]) => name).join(), "")
  }
}

/** To read, write and run a file, for `access`. */
const ALL_THREE = 7
/** Calls after each other, all of them by root. */
const STEPS: Readonly<Record<string, (h: Hand) => number>> = {
  stat: (h) => stat(h, "/home/u/pub/deep/er"),
  "stat through a link": (h) => stat(h, "/homel/pub/deep"),
  "stat of nothing": (h) => stat(h, "/home/u/pub/nothing"),
  "stat below a file": (h) => stat(h, "/home/u/file/x"),
  access: (h) => access(h, "/home/u/file", 4),
  "access to run it": (h) => access(h, "/home/u/file", ALL_THREE),
  readlink: (h) => readlink(h, "/open/slash"),
  chmod: (h) => chmod(h, "/home/u/ro", 0o600),
  "set times": (h) => setTimes(h, "/home/u/group"),
  mkdir: (h) => mkdir(h, "/home/u/pub/deep/new"),
  "mkdir again": (h) => mkdir(h, "/home/u/pub/deep/new"),
  "mkdir below nothing": (h) => mkdir(h, "/home/u/pub/nothing/new"),
  symlink: (h) => symlink(h, "../file", "/home/u/pub/way"),
  "stat through the new link": (h) => stat(h, "/home/u/pub/way"),
  link: (h) => link(h, "/home/u/file", "/home/v/second"),
  "link to a name that is there": (h) => link(h, "/home/u/ro", "/home/v/second"),
  "rename to another directory": (h) => rename(h, "/home/u/ro", "/home/v/ro"),
  "rename over a file": (h) => rename(h, "/home/v/ro", "/home/u/group"),
  "rename a directory": (h) => rename(h, "/home/u/pub/deep/er", "/home/v/er"),
  "rename a directory into itself": (h) => rename(h, "/home/u/pub", "/home/u/pub/deep/in"),
  "rename over a directory with names": (h) => rename(h, "/home/v/er", "/home/u/pub"),
  "rename nothing": (h) => rename(h, "/home/u/nothing", "/home/v/nothing"),
  "rmdir of one with names": (h) => rmdir(h, "/home/u/pub"),
  rmdir: (h) => rmdir(h, "/home/u/pub/deep/new"),
  "rmdir of a file": (h) => rmdir(h, "/home/u/file"),
  unlink: (h) => unlink(h, "/home/v/second"),
  "unlink a directory": (h) => unlink(h, "/home/u/pub"),
  "unlink nothing": (h) => unlink(h, "/home/v/second"),
  truncate: (h) => truncate(h, "/home/u/file", 5000),
  "truncate to make it longer": (h) => truncate(h, "/home/u/file", 9000),
  chdir: (h) => chdir(h, "/home/u/pub"),
  "stat from there": (h) => stat(h, "deep/../../file"),
}
/** What is in the system afterwards. */
const LOOKED_AT = [
  "/home/u/file",
  "/home/u/group",
  "/home/u/ro",
  "/home/u/pub/way",
  "/home/u/pub/deep",
  "/home/u/pub/deep/new",
  "/home/v/er",
  "/home/v/second",
] as const
function seenAt(h: Hand, path: string): string {
  const errno = stat(h, path)
  if (errno !== 0) return `errno ${errno}`
  const { type, mode, nlink, size, uid, gid } = h.look(path)
  return [type, mode, nlink, size, uid, gid].join()
}
const make = (h: Hand, path: string): number => open(h, path, Open.CREAT)
/** Opens a file and closes it, because the names around an open file stay in memory. The answer is an errno. */
const opens =
  (path: string, flags = 0) =>
  (h: Hand): number => {
    const fd = open(h, path, flags)
    return fd < 0 ? -fd : h.world.by.close(h.task, fd)
  }

const ENTRY_BYTES = 24
/** The names in what a list has told. */
function namesIn(bytes: Uint8Array): string {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length)
  const names: string[] = []
  for (let at = 0; at + ENTRY_BYTES <= bytes.length;) {
    const length = view.getUint32(at + 16, true)
    const name = bytes.subarray(at + ENTRY_BYTES, at + ENTRY_BYTES + length)
    names.push(new TextDecoder().decode(name))
    at += ENTRY_BYTES + length
  }
  return names.join()
}

/** What can be missing, and a call that needs it. */
const MISSING: Readonly<Record<string, readonly [(cold: Cold) => void, (h: Hand) => number]>> = {
  names: [(cold) => cold.near.forget(), (h) => stat(h, "/home/u/pub")],
  room: [(cold) => cold.fillUp(true), (h) => resize(h, 0, 1_000_000)],
}
/** Makes the call in a Worker where `act` runs once, at the first moment after so many steps when nobody has the lock and `act` can. */
function callWith(
  cold: Cold,
  steps: number,
  call: (h: Hand) => number,
  act: () => boolean,
): { answer: number; hasActed: boolean } {
  const { h } = cold
  const { world } = h
  let left = steps
  let hasActed = false
  const step = (): void => {
    if (hasActed || left-- > 0 || world.files.lock.holder !== 0) return
    hasActed = true
    hasActed = act()
  }
  h.with(newWorker(world.kernel.memory, world.at, WORKER, world.tasks, step))
  const answer = cold.try(call)
  h.with(world)
  return { answer, hasActed }
}

/** The calls of a host, with a core that needs the disk for each of them. */
class Needy extends HostCalls {
  lookAfter(): never {
    throw new Error("unexpected terminal work in a disk request")
  }
  readonly kernel = {
    create_host: () => Answer.NEEDS,
    wait_into: () => 0,
    abandon: () => undefined,
  }
  readonly worker = WORKER
  protected readonly words = Int32Array.of(Answer.NEEDS, 0, 0)
  readonly stage = new Uint8Array(0)
  protected readonly around = { awaitLock() {}, parkedAt: 0 }
}
/**
 * One step of a `posix_spawn`, which the Worker takes for `child` while its parent waits where a program would sleep. The answer is
 * a descriptor or a negative errno. All steps of one start have the same `by`.
 */
const forChild =
  (f: Findings, child: Task, action: FileAction, by?: Unfinished) =>
  ({ task, world: { calls, kernel } }: Hand): number => {
    const unfinished = by ?? new Unfinished(task.slot)
    const wakes = (): number => kernel.proc(task.slot, P.Wake)
    calls.caller = task
    try {
      for (;;) {
        const answer = applyAction(calls, child, action, unfinished)
        if (answer !== BLOCK) return answer
        f.equal("the wake word that the parent has to see", kernel.parkedAt, wakes())
        parking.park!()
        f.isTrue("nobody has woken the parent", kernel.parkedAt !== wakes())
      }
    } finally {
      calls.caller = undefined
    }
  }
/** Which file `look` finds for `task`: its volume and its number. It has to find one, because two that find nothing are alike too. */
function whereIs(cold: Cold, task: Task, look: (h: Hand) => number): string {
  const { seat } = cold.h.world
  const { proc } = seat
  seat.proc = task
  try {
    cold.gives("look which file it is", look, 0)
    return identityOf(cold.h)
  } finally {
    seat.proc = proc
  }
}
/** Which file such a step has given to the child: the one at its descriptor, or the directory where it works. */
const given = (cold: Cold, child: Task, action: FileAction): string =>
  whereIs(cold, child, (h) =>
    action.kind === FileActionKind.OPEN ? fstat(h, action.fd) : stat(h, "."),
  )
/** Makes a call of the host for the first process until it doesn't have to wait any more. */
function untilDone<T>(f: Findings, { task, world: { kernel } }: Hand, call: () => T): T {
  const wakes = (): number => kernel.proc(task.slot, P.Wake)
  for (;;) {
    const answer = call()
    if (answer !== BLOCK) return answer
    f.equal("the wake word that the caller has to see", kernel.parkedAt, wakes())
    parking.park!()
    f.isTrue("nobody has woken the caller", kernel.parkedAt !== wakes())
  }
}
function thrownBy(act: () => unknown): string {
  try {
    act()
  } catch (error) {
    return String(error)
  }
  return "nothing"
}

/**
 * While a call waits, another thread puts what is open as `from` at the number `to` too. A call that says so and does nothing would
 * leave the file that was there.
 */
function putsAt(f: Findings, h: Hand, other: Task, from: number, to: number): void {
  const { by, kernel } = h.world
  const [before, source] = [to, from].map((fd) => kernel.file(other.home, fd))
  f.isTrue(`${from} and ${to} are open`, source! >= 0 && before! >= 0)
  f.isTrue(`${from} and ${to} are two files`, source !== before)
  f.equal("dup by another thread", by.dup(other, from, to, true, false), to)
  f.equal(`the open file at ${to}`, kernel.file(other.home, to), source)
  f.equal(`the open file at ${from}`, kernel.file(other.home, from), source)
}
/**
 * Another thread of the program. What it answers takes that one to the directory behind descriptor `fd`, with the whole program. It
 * may end after that.
 */
function anotherThread(
  f: Findings,
  h: Hand,
  other = secondThread(h),
): (fd: number, ends?: boolean) => void {
  const { by, kernel } = h.world
  return (fd, ends = false) => {
    const before = kernel.proc(h.task.slot, P.Cwd) - 1
    f.equal("fchdir by another thread", by.call(other, "fchdir", fd), 0)
    const [now, wanted] = [kernel.proc(h.task.slot, P.Cwd) - 1, kernel.file(h.task.slot, fd)]
    f.isTrue("the program still works at the same open file", now !== before)
    f.equal("the inode where the program works", inodeBehind(h, now), inodeBehind(h, wanted))
    if (ends) h.world.processes.end(other.slot, THREAD_OVER)
  }
}
/** The row of the file at `path`, which the program has open as `fd`. */
function openRow(f: Findings, h: Hand, path: string, fd: number): number {
  const row = fileRow(h, path)
  f.equal(`the row of ${path}`, row, inodeBehind(h, h.world.kernel.file(h.task.slot, fd)))
  return row
}
function inodeBehind({ world: { kernel, store, at } }: Hand, file: number): number {
  const handle = at.handle + handleOfRow(kernel.words, file) * HandleField.WORDS
  return store[handle + HandleField.INODE]!
}
/** Makes two directories in the one at `path`, which the program has open as 0 and 1 then. It works in the first. */
function makeTwo(
  f: Findings,
  cold: Cold,
  path: string,
  fill: (path: string, index: number) => void,
): void {
  for (const [index, name] of TWO.entries()) {
    cold.gives("mkdir", (h) => mkdir(h, path + name), 0)
    fill(path + name, index)
    const fd = cold.try((h) => open(h, path + name))
    f.equal("its number", fd, index)
  }
  f.equal("fchdir", fchdir(cold.h, 0), 0)
}
const TWO = ["/one", "/two"] as const
/** A relative path of these always starts where the program works. */
const FROM_HERE = ["chdir", "bind", "connect"]
/** Makes a call with a new local socket, and closes that. */
function withSocket(h: Hand, call: (fd: number) => number): number {
  const made = net(h, "socket", Domain.UNIX, SocketType.STREAM, 0, OUT)
  if (made !== 0) return made
  const fd = moved(h)
  const errno = call(fd)
  return h.world.by.close(h.task, fd) || errno
}
/** From now on somebody listens at the address, as `to`. */
const listenAt = (h: Hand, address: Uint8Array, to: number): number =>
  withSocket(h, (fd) => {
    const errno = netWith(h, "bind", fd, address) || net(h, "listen", fd, 1)
    if (errno !== 0) return errno
    return h.world.by.dup(h.task, fd, to, true, false) === to ? 0 : -1
  })
/** The address of the other side. */
function peerOf(h: Hand, fd: number): string {
  const { bytes, view } = placeOf(h.world).guest
  view.setUint32(LENGTH, LONGEST_NAME, true)
  const errno = net(h, "getpeername", fd, ADDRESS, LENGTH)
  return errno === 0
    ? bytes.slice(ADDRESS, ADDRESS + view.getUint32(LENGTH, true)).join()
    : `errno ${errno}`
}

/** In a small memory where this is not a quarter, the disk Worker lets everything go that can leave whenever it brings something. */
const [SMALL, FEW_LEFT] = [128, 20]
/** What the disk Worker brings for one question at most. */
const PAGES_AT_ONCE = 64
/** No case here waits as often. */
const TOO_OFTEN = 400
function positionOf({ task, world }: Hand, fd: number): number {
  const { kernel } = world
  return positionAt(world, handleOfRow(kernel.words, kernel.file(task.slot, fd)))
}
/** Each page of a file has bytes of its own. */
const markOf = (page: number): number => 1 + (page % 250)
/**
 * A program with a file of which only the disk has the pages, each in a place of its own. The rest of memory is full of what a full
 * disk doesn't take, but for `left` pages. In memory the file is in a volume that is never saved.
 */
function crowded(
  f: Findings,
  count: number,
  left: number,
  isInMemory = false,
  source?: Uint8Array,
) {
  const cold = new Cold(f, { pages: SMALL })
  const { h, near, words } = cold
  if (isInMemory) h.world.root.mount("/open/d", SMALL)
  const path = "/open/d/pieces"
  const fd = cold.try(() => make(h, path))
  if (source) cold.gives("allow execution", () => chmod(h, path, 0o755), 0)
  const other = cold.try(() => make(h, "/open/other"))
  const program = new Program(h, Math.ceil((BUFFER + (count + 1) * PAGE_BYTES) / WASM_PAGE))
  const waits = { count: 0 }
  program.onPark = () => {
    if (++waits.count > TOO_OFTEN) throw new Error("it asks for ever")
    cold.serve()
  }
  const writes = (to: number, page: number): number | undefined => {
    const at = page * PAGE_BYTES
    const part = to === fd ? source?.subarray(at, at + PAGE_BYTES) : undefined
    if (part) program.bytes.set(part, BUFFER)
    else program.bytes.fill(markOf(page), BUFFER, BUFFER + PAGE_BYTES)
    program.list([BUFFER, part?.length ?? PAGE_BYTES])
    return program.writeAt(to, page * PAGE_BYTES)
  }
  // From the end to the start, so that no page lies behind the one before it.
  for (let page = count - 1; page >= 0; page--) {
    f.equal(`page ${page}`, writes(fd, page), 0)
    near.disk.commit()
  }
  near.forget()
  cold.file.isDiskFull = true
  for (let page = 0; words[Head.PAGES_LEFT]! > left && writes(other, page) === 0; page++);
  waits.count = 0
  return { cold, program, fd, waits, path }
}

/** What a read finds of a file with a few pages. */
interface Damaged {
  /** So many pages are in memory, and the disk cannot bring the next one. */
  readonly there: number
  /** So many pages the read wants. */
  readonly wanted: number
  /** Another process has the same open file, and makes the next read. */
  readonly isShared: boolean
  /** The disk is gone, and not only a place of it. */
  readonly isGone: boolean
}
function readsWhatIsThere(f: Findings, { there, wanted, isShared, isGone }: Damaged): void {
  const PAGES = 6
  const [bytes, part] = [wanted * PAGE_BYTES, there * PAGE_BYTES]
  const what = `${wanted} pages with ${there} in memory${isShared ? ", of two processes" : ""}${isGone ? ", without a disk" : ""}`
  const cold = new Cold(f)
  const { h, file } = cold
  const { seat } = h.world
  const fd = cold.try(() => make(h, "/open/long"))
  f.equal(`${what}: write`, fill(h, fd, PAGES * PAGE_BYTES), 0)
  f.equal(`${what}: back to the start`, seek(h, fd, 0), 0)
  const next = isShared ? childOf(h, h.task) : h.task
  cold.cold(`${what}: the first pages`, () => readAt(h, fd, 0, part), 0)
  if (isGone) cold.lose()
  else file.isBad = true
  cold.gives(`${what}: at a place`, () => readAt(h, fd, 0, bytes), 0)
  f.equal(`${what}: what that brings`, moved(h), part)
  f.equal(`${what}: the position after it`, positionOf(h, fd), 0)
  cold.gives(what, () => read(h, fd, bytes), 0)
  f.equal(`${what}: what it brings`, moved(h), part)
  f.equal(`${what}: the position`, positionOf(h, fd), part)
  seat.proc = next
  cold.gives(`${what}: the next read`, () => read(h, fd, bytes), Errno.IO)
  f.equal(`${what}: the position after the error`, positionOf(h, fd), part)
  if (!isGone) {
    file.isBad = false
    cold.gives(`${what}: a read of the rest`, () => read(h, fd, PAGES * PAGE_BYTES), 0)
    f.equal(`${what}: the rest`, moved(h), (PAGES - there) * PAGE_BYTES)
  }
  f.isWhole(h)
}
/** One step brings two pages. So the first step comes to the lost page, or the second one at its start or later. */
function readBeforeLostPages(f: Findings, isShared: boolean): void {
  const reads = [1, 2, 3].flatMap((there) => [
    { there, wanted: there + 1 },
    { there, wanted: 6 },
  ])
  for (const isGone of [false, true])
    for (const each of reads) readsWhatIsThere(f, { ...each, isShared, isGone })
}

/** A call that asks the disk for something. */
interface Asking {
  readonly what: string
  readonly call: () => number
  /** So many pages of the file are in memory when it begins. */
  readonly there?: number
  /** So many pages it reads. */
  readonly brings?: number
}
/** What another thread does while a call waits. */
interface Away {
  /** At which wait of the call another thread changes both ways to the directory, or 0. */
  readonly at: number
  readonly goes: () => void
}

/** At this cache size a short step spans eight pages, including the partial first page. */
const SHORT_STEP = SMALL / 16
const WriteAt = {
  PLACE: "pwrite",
  POSITION: "write",
  SHARED: "shared write",
} as const
type WriteAt = (typeof WriteAt)[keyof typeof WriteAt]

function overwrite(f: Findings, pages: number, left: number, at: WriteAt): void {
  const bytes = pages * PAGE_BYTES
  const { cold, program, fd, waits, path } = crowded(f, pages + 1, left, true)
  const { h, words } = cold
  const what = `${at} of ${pages} pages with ${left} free`
  const promised = at === WriteAt.SHARED ? SHORT_STEP - 2 : SHORT_STEP
  if (at === WriteAt.SHARED) f.equal("dup", program.dup(fd, NUMBER), NUMBER)
  f.equal("seek", program.seek(fd, FEW_BYTES, Whence.SET), 0)
  const row = h.world.at.inode + h.world.rowOf(path) * Inode.WORDS
  const version = row + Inode.CONTENTS
  const contents = () => words.subarray(version, version + 2).join()
  const before = contents()
  const serve = program.onPark
  program.onPark = () => {
    if (pages + 1 <= promised) {
      f.equal(`${what}: position while waiting`, positionOf(h, fd), FEW_BYTES)
      f.equal(`${what}: contents while waiting`, contents(), before)
    }
    serve()
  }
  program.bytes.fill(255, BUFFER, BUFFER + bytes)
  program.list([BUFFER, bytes])
  const placed = at === WriteAt.PLACE
  const errno = placed ? program.writeAt(fd, FEW_BYTES) : program.write(fd)
  f.equal(what, errno, 0)
  if (errno !== 0) return
  f.equal(`${what}: written`, program.moved, bytes)
  const end = FEW_BYTES + bytes
  f.equal(`${what}: position`, positionOf(h, fd), placed ? FEW_BYTES : end)
  f.isTrue(`${what}: waited for pages`, waits.count > 0)
  program.onPark = serve
  const size = (pages + 1) * PAGE_BYTES
  program.bytes.fill(0, BUFFER, BUFFER + size)
  program.list([BUFFER, size])
  f.equal(`${what}: read back`, program.readAt(fd, 0), 0)
  f.equal(`${what}: read count`, program.moved, size)
  const wrong = program.bytes.subarray(BUFFER, BUFFER + size).findIndex((byte, i) => {
    if (i >= FEW_BYTES && i < end) return byte !== 255
    return byte !== markOf(Math.floor(i / PAGE_BYTES))
  })
  f.equal(`${what}: first wrong byte`, wrong, -1)
  f.isWhole(h)
}

const cases: Cases = {
  "names that are only on the disk are there for every call with a path"(f) {
    const warm = new Hand(false)
    const cold = new Cold(f)
    for (const [what, step] of Object.entries(STEPS)) cold.cold(what, step, step(warm))
    for (const path of LOOKED_AT) {
      cold.near.forget()
      let seen = ""
      cold.try((h) => {
        seen = seenAt(h, path)
        return 0
      })
      f.equal(path, seen, seenAt(warm, path))
    }
    f.isTrue("directories that came back", cold.near.disk.names.brought > LOOKED_AT.length)
    f.isWhole(cold.h)
  },
  "an open finds, makes and cuts a file in a directory that is only on the disk"(f) {
    const cold = new Cold(f)
    const isNew = Open.CREAT | Open.EXCL
    cold.cold("to read", opens("/home/u/file"), 0)
    cold.cold("a new one", opens("/home/u/pub/new", Open.CREAT), 0)
    cold.cold("one that must not be there", opens("/home/u/pub/new", isNew), Errno.EXIST)
    cold.cold("a new one that must not be there", opens("/home/u/pub/newer", isNew), 0)
    cold.cold("to cut it", opens("/home/u/file", Open.TRUNC), 0)
    f.equal("its size", cold.look("/home/u/file").size, 0)
    cold.cold("nothing", opens("/home/u/pub/nothing"), Errno.NOENT)
    f.isWhole(cold.h)
  },
  "a list has the names of a directory that left memory while it was open"(f) {
    const cold = new Cold(f)
    const warm = new Hand(false)
    const names = (h: Hand): string => {
      f.equal("its answer", list(h, 0), 0)
      return namesIn(bytesOf(h))
    }
    for (const h of [warm, cold.h]) f.equal("open", h.open("/home/u"), 0)
    let found = ""
    const lists = (h: Hand): number => {
      found = names(h)
      return 0
    }
    cold.cold("list", lists, 0)
    f.equal("names", found, names(warm))
    f.isWhole(cold.h)
  },
  "a file gets longer whose last page is only on the disk"(f) {
    for (const how of ["path", "descriptor"] as const) {
      const cold = new Cold(f)
      const { h } = cold
      const fd = cold.try(() => make(h, "/open/long"))
      f.equal("write", fill(h, fd, 3 * PAGE_BYTES), 0)
      const cut = PAGE_BYTES + 100
      const call = (size: number): number =>
        how === "path" ? truncate(h, "/open/long", size) : resize(h, fd, size)
      cold.gives(`cut by its ${how}`, () => call(cut), 0)
      cold.cold(`longer again by its ${how}`, () => call(2 * PAGE_BYTES), 0)
      cold.gives("read", () => readAt(h, fd, 0, 3 * PAGE_BYTES), 0)
      const bytes = bytesOf(h)
      f.equal("its size", bytes.length, 2 * PAGE_BYTES)
      const isRight = bytes.every((byte, at) => byte === (at < cut ? 1 + (at % 251) : 0))
      f.isTrue("the bytes up to the cut, and zeros after it", isRight)
      f.isWhole(h)
    }
  },
  // The disk tries to evict the directory before and after the rename.
  "a file stays in memory while it is cut by its name, even across a rename"(f) {
    const [SIZE, own, moved] = [3, "/open/own", "/open/moved"]
    for (const isRenamed of [false, true]) {
      const cold = new Cold(f)
      const { h, near } = cold
      const { core } = h.world.kernel
      if (!(core instanceof TimedCore)) throw new Error("no clock for the cut")
      makeFarApart(h, own)
      const row = fileRow(h, own)
      const other = new Program(h)
      other.by = childOf(h, h.task)
      other.onPark = () => cold.serve()
      const at = h.world.at.inode + row * Inode.WORDS
      core.afterFirstStep(() => {
        near.forget()
        f.equal("the file kept for the cut", h.world.kernel.proc(h.task.slot, P.Cuts), row)
        if (!isRenamed) return
        f.equal("rename", other.rename(AT_CWD, own, AT_CWD, moved), 0)
        near.forget()
      })
      cold.gives("cut", () => truncate(h, own, SIZE), 0)
      const path = isRenamed ? moved : own
      f.equal(`the size of ${path}`, cold.look(path).size, SIZE)
      f.equal(`the row of ${path}`, fileRow(h, path), row)
      near.forget()
      f.equal("the row is free after the last step", cold.words[at + Inode.MODE], 0)
      f.equal("the evicted file left no number", cold.words[at + Inode.FILE], 0)
      near.end()
      f.isWhole(h)
    }
  },
  "another thread puts another file in the place of the one that a call waits for"(f) {
    const [first, second] = ["/open/first", "/open/second"] as const
    const BEFORE = 100
    const LONG = 5 * PAGE_BYTES
    const forPage = (cold: Cold): void => cold.near.forget()
    const forOldPage = (cold: Cold): void => {
      const inode = openRow(f, cold.h, first, 1)
      cold.near.forget()
      cold.leaveAsked(inode)
    }
    const forRoom = (cold: Cold): void => cold.fillUp(true)
    const reads = (h: Hand): number => (read(h, 1, LONG) === 0 ? moved(h) : NO_ANSWER)
    const waits = {
      "longer again": [forPage, (h: Hand) => resize(h, 1, 5000), 5000, 0],
      "longer on a full disk": [forRoom, (h: Hand) => resize(h, 1, 5000), 5000, 0],
      "a write on a full disk": [forRoom, (h: Hand) => fill(h, 1, 5000), 5000, 0],
      "a long write on a full disk": [forRoom, (h: Hand) => fill(h, 1, LONG), LONG, 0],
      "a read": [forPage, reads, BEFORE, BEFORE],
      "a read behind an old request": [forOldPage, reads, BEFORE, BEFORE],
      "a write behind an old request": [
        forOldPage,
        (h: Hand) => fillAt(h, 1, 1, BEFORE),
        BEFORE + 1,
        0,
      ],
    } as const
    const ways = Object.entries(waits).flatMap(([what, wait]) => [
      { what, wait, isWatched: false },
      { what: `${what}, watched from then on`, wait, isWatched: true },
    ])
    for (const { what, wait, isWatched } of ways) {
      const [prepare, call, size, want] = wait
      const cold = new Cold(f)
      const { h } = cold
      for (const [fd, path] of [second, first].entries()) {
        cold.gives("open", () => make(h, path), fd)
        f.equal("write", fill(h, fd, 2 * PAGE_BYTES), 0)
        f.equal("back to the start", seek(h, fd, 0), 0)
      }
      cold.gives("cut", () => resize(h, 1, BEFORE), 0)
      const other = secondThread(h)
      prepare(cold)
      let hasCome = false
      cold.gives(what, call, want, () => {
        cold.serve()
        if (cold.parks > 1) return
        putsAt(f, h, other, 0, 1)
        hasCome = true
        if (isWatched) hearOf(h, Change.READ | Change.WRITTEN)
      })
      f.isTrue(`${what}: it waited for nothing`, cold.parks > 0)
      f.isTrue(`${what}: no other thread came`, hasCome)
      f.equal(`${what}: the first file`, cold.look(first).size, size)
      f.equal(`${what}: the second file`, cold.look(second).size, 2 * PAGE_BYTES)
      const wanted = isWatched ? Change.READ | Change.WRITTEN : 0
      f.equal(`${what}: what the page wants to hear`, h.world.store[Head.WATCHED], wanted)
      f.isWhole(h)
    }
  },
  "a call with a path goes on where it began, wherever another thread goes while it waits"(f) {
    /** More than one change can take away. */
    const LONG = (STEP_PAGES + 10) * PAGE_BYTES
    /** It waits for the names, and then for the last page. */
    const LONGER = "truncate to make it longer"
    let told = ""
    const tells = (errno: number, text: () => string): number => {
      told = errno === 0 ? text() : ""
      return errno
    }
    const calls: Readonly<Record<string, (h: Hand) => number>> = {
      stat: (h) => tells(stat(h, "x"), () => toldOf(h)),
      access: (h) => access(h, "x", ALL_THREE - 1),
      readlink: (h) => tells(readlink(h, "way"), () => new TextDecoder().decode(bytesOf(h))),
      list: (h) => tells(list(h, NUMBER), () => namesIn(bytesOf(h))),
      chmod: (h) => chmod(h, "x", 0o600),
      "set times": (h) => setTimes(h, "x"),
      truncate: (h) => truncate(h, "x", 7),
      "truncate a long one": (h) => truncate(h, "long", 7),
      [LONGER]: (h) => truncate(h, "x", 5000),
      "make a file": opens("new", Open.CREAT),
      "empty a file": opens("x", Open.TRUNC),
      "empty a long one": opens("long", Open.TRUNC),
      mkdir: (h) => mkdir(h, "new"),
      symlink: (h) => symlink(h, "x", "new"),
      link: (h) => link(h, "x", "new"),
      rename: (h) => rename(h, "x", "new"),
      unlink: (h) => unlink(h, "x"),
      rmdir: (h) => rmdir(h, "in"),
      chdir: (h) => chdir(h, "in"),
      bind: (h) => withSocket(h, (fd) => netWith(h, "bind", fd, unix("new"))),
      connect: (h) =>
        withSocket(h, (fd) => tells(netWith(h, "connect", fd, unix("door")), () => peerOf(h, fd))),
    }
    const PARTS = ["", "/x", "/long", "/way", "/in", "/new"]
    const makeFile = (cold: Cold, path: string, size: number): void => {
      const { h } = cold
      const fd = cold.try(() => open(h, path, Open.CREAT))
      f.equal("write", fillAt(h, fd, 0, 100), 0)
      cold.gives("size", () => resize(h, fd, size), 0)
      f.equal("close", h.world.by.close(h.task, fd), 0)
    }
    /** Makes the call in two new directories below `path`. Then the program is as before. */
    const makeCall = (
      cold: Cold,
      path: string,
      what: string,
      start: number,
      away: Away,
    ): string => {
      const { h } = cold
      const { by, kernel } = h.world
      cold.gives("mkdir", () => mkdir(h, path), 0)
      makeTwo(f, cold, path, (path, index) => {
        cold.gives("mkdir", () => mkdir(h, `${path}/in`), 0)
        cold.gives("symlink", () => symlink(h, `to${index}`, `${path}/way`), 0)
        makeFile(cold, `${path}/x`, 100 + index)
        makeFile(cold, `${path}/long`, LONG + index)
        cold.gives("a listener", () => listenAt(h, unix(`${path}/door`), DOORS + index), 0)
      })
      f.equal("the number to start at", by.dup(h.task, 0, NUMBER, true, false), NUMBER)
      told = ""
      let hasGone = false
      const park = (): void => {
        cold.serve()
        if (cold.parks !== away.at) return
        away.goes()
        hasGone = true
      }
      const call = calls[what]!
      Object.assign(startsAt, { from: start, to: start })
      cold.cold(what, call, 0, park)
      Object.assign(startsAt, { from: AT_CWD, to: AT_CWD })
      hearOf(h, 0)
      f.isTrue(`${what}: it waited for nothing`, cold.parks > 0)
      const wait = `${what} ${start}`
      if (away.at === 0) waited.set(wait, cold.parks)
      else f.equal(`${what}: another thread came`, hasGone, waited.get(wait)! >= away.at)
      const second = kernel.proc(h.task.slot, P.UsesToo)
      f.equal(`${what}: the second file that it still keeps`, second, 0)
      if (what === "chdir") cold.gives("stat", () => tells(stat(h, "."), () => toldOf(h)), 0)
      cold.gives("chdir", () => chdir(h, "/"), 0)
      for (const fd of [0, 1, NUMBER, DOORS, DOORS + 1]) f.equal("close", by.close(h.task, fd), 0)
      return told
    }
    /** How often each call waits when nobody else does anything. */
    const waited = new Map<string, number>()
    /** What each call tells, and what is there afterwards. */
    const afterAll = (start: number, at: number, isWatched: boolean): Map<string, string> => {
      const cold = new Cold(f)
      const { h } = cold
      const other = secondThread(h)
      const goesTo = anotherThread(f, h, other)
      const goes = (): void => {
        putsAt(f, h, other, 1, NUMBER)
        goesTo(1)
        if (isWatched) hearOf(h, ALL_CHANGES)
      }
      const seen = new Map<string, string>()
      for (const [index, what] of Object.keys(calls).entries()) {
        // A list has nothing but a number to start at, and the others have none.
        if (start === AT_CWD ? what === "list" : FROM_HERE.includes(what)) continue
        const path = `/open/${index}`
        const lines = [makeCall(cold, path, what, start, { at, goes })]
        for (const name of TWO.flatMap((name) => PARTS.map((part) => name + part)))
          cold.try((h) => lines.push(`${name} ${seenAt(h, path + name)}`))
        seen.set(what, lines.join("\n"))
      }
      f.isWhole(h)
      return seen
    }
    for (const start of [AT_CWD, NUMBER]) {
      const alone = afterAll(start, 0, false)
      const how = start === AT_CWD ? "from where it works" : "from a descriptor"
      for (const [at, isWatched] of [
        [1, false],
        [1, true],
        [2, false],
        [2, true],
      ] as const)
        for (const [what, seen] of afterAll(start, at, isWatched))
          f.equal(
            `${what} ${how}, wait ${at}${isWatched ? ", watched from then on" : ""}`,
            seen,
            alone.get(what),
          )
    }
    f.isTrue(`${LONGER}: it waited only once`, waited.get(`${LONGER} ${AT_CWD}`)! > 1)
  },
  "a watch is on what the path led to where the call began, wherever another thread goes while it waits"(
    f,
  ) {
    const cold = new Cold(f)
    const { h } = cold
    makeTwo(f, cold, "/open", (path) => cold.gives("mkdir", () => mkdir(h, `${path}/in`), 0))
    const goesTo = anotherThread(f, h)
    const program = new WatchProgram(h)
    program.onPark = () => parking.park!()
    const inotify = program.inotify(Flag.NONBLOCK)!
    f.isTrue(`a descriptor: ${inotify}`, inotify >= 0)
    const park = (): void => {
      cold.serve()
      if (cold.parks === 1) goesTo(1)
    }
    const watches = (): number => program.observe(inotify, "in", Change.CREATED)!
    cold.near.forget()
    cold.gives("inotify_add_watch", watches, 1, park)
    f.isTrue("it waited for nothing", cold.parks > 0)
    const heardAfter = (path: string): string | number | undefined => {
      cold.gives("mkdir", () => mkdir(h, path), 0)
      return program.news(inotify)
    }
    const created = (Change.CREATED | Bit.ISDIR) >>> 0
    f.equal("where the call began", heardAfter("/open/one/in/new"), `1:${created.toString(16)} new`)
    f.equal("where the program is now", heardAfter("/open/two/in/new"), Errno.AGAIN)
    f.isWhole(h)
  },
  "a call goes on from the directory where it began when the thread that has left it is over"(f) {
    const cold = new Cold(f)
    const { h } = cold
    // Nobody has to bring the names of an empty directory.
    makeTwo(f, cold, "/open", (path) => cold.gives("mkdir", () => mkdir(h, `${path}/in`), 0))
    const goesTo = anotherThread(f, h)
    cold.near.forget()
    const park = (): void => {
      cold.serve()
      if (cold.parks === 1) goesTo(1, true)
    }
    cold.gives("mkdir", () => mkdir(h, "new"), 0, park)
    f.isTrue("it waited for nothing", cold.parks > 0)
    cold.gives("stat where it began", () => stat(h, "/open/one/new"), 0)
    cold.gives("stat where the program is now", () => stat(h, "/open/two/new"), Errno.NOENT)
    f.isWhole(h)
  },
  // It keeps its socket then, and with one thread alone nobody keeps the directory where the path starts.
  "a connect that has waited for room looks its path up again when the other thread is over"(f) {
    const cold = new Cold(f)
    const { h } = cold
    const [HOME, DOOR] = ["/open/home", "/open/home/door"]
    cold.gives("mkdir", () => mkdir(h, HOME), 0)
    f.equal("the directory", open(h, HOME), 0)
    f.equal("chdir", chdir(h, HOME), 0)
    const server = new Talker(f, h, childOf(h, h.task))
    const listener = server.listener(unix(DOOR))
    const quick = SocketType.STREAM | TypeFlag.NONBLOCK
    while (server.connect(server.socket(Domain.UNIX, quick), unix(DOOR)) === 0);
    const goesTo = anotherThread(f, h)
    const waits: string[] = []
    parking.park = () => {
      if (waits.length > 2) throw new Error("it waits for ever")
      waits.push(cold.isAsked ? "the disk" : "room")
      if (cold.isAsked) return cold.serve()
      goesTo(0, true)
      cold.near.forget()
      f.equal("accept", server.accept(listener), 0)
    }
    const connects = (fd: number): number => netWith(h, "connect", fd, unix("door"))
    f.equal("connect", withSocket(h, connects), 0)
    parking.park = undefined
    f.equal("what it waited for", waits.join(), "room,the disk")
    for (const word of [P.Uses, P.UsesToo])
      f.equal("a file that the thread still keeps", h.world.kernel.proc(h.task.slot, word), 0)
    f.isWhole(h)
  },
  "an open of a FIFO that has waited for its directory waits for the other end of that very one"(
    f,
  ) {
    const cold = new Cold(f)
    const { h } = cold
    const { kernel } = h.world
    makeTwo(f, cold, "/open", (path) => {
      cold.gives("mkfifo", (h) => mkfifo(h, `${path}/pipe`), 0)
    })
    const writer = new Program(h)
    writer.by = childOf(h, h.task, WORKER)
    const goesTo = anotherThread(f, h)
    cold.near.forget()
    let [asked, waits] = [0, 0]
    parking.park = () => {
      if (cold.isAsked) {
        cold.serve()
        if (++asked === 1) goesTo(1)
        return
      }
      if (++waits > 1) throw new Error("it waits for ever")
      f.equal("the other end", writer.open("/open/one/pipe", Rights.WRITE), 0)
    }
    const fd = open(h, "pipe")
    parking.park = undefined
    f.isTrue(`the descriptor: ${fd}`, fd >= 0)
    f.equal("waits for the other end", waits, 1)
    for (const word of [P.Uses, P.UsesToo])
      f.equal("a file that the thread still keeps", kernel.proc(h.task.slot, word), 0)
    f.isWhole(h)
  },
  "a long write into a volume in memory wakes the disk Worker before it has to wait for it"(f) {
    const [PAGES, WRITE] = [256, 20]
    const cold = new Cold(f, { pages: PAGES })
    const { h, words } = cold
    h.world.root.mount("/open", PAGES)
    const fd = cold.try(() => make(h, "/open/long"))
    const areFew = (): boolean => words[Head.PAGES_LEFT]! < PAGES / 4
    let woken = 0
    for (let i = 0; cold.parks === 0 && i < PAGES / WRITE; i++) {
      words[Head.DISK_IDLE] = DiskState.IDLE
      const [before, wereFew] = [words[Head.DISK_WAKE], areFew()]
      cold.gives(`write ${i}`, () => fill(h, fd, WRITE * PAGE_BYTES), 0)
      if (cold.parks > 0) {
        f.isTrue("it waited though many pages were left", wereFew)
        break
      }
      const isWoken = words[Head.DISK_WAKE] !== before
      f.equal(`woken by write ${i}`, isWoken, areFew())
      woken += Number(isWoken)
    }
    f.isTrue("no write had to wait", cold.parks > 0)
    f.isTrue("nobody woke the disk Worker before a write waited", woken > 0)
    f.isWhole(h)
  },
  "the disk cannot read the names or the page"(f) {
    const cold = new Cold(f)
    const { h, file } = cold
    const fd = cold.try(() => make(h, "/open/long"))
    f.equal("write", fill(h, fd, PAGE_BYTES + 100), 0)
    // The disk Worker has the names of so few files in its own memory.
    const refuses = (): void => cold.answer(-Errno.IO)
    cold.cold("stat", (h) => stat(h, "/home/u/pub"), Errno.IO, refuses)
    cold.cold("rename", (h) => rename(h, "/open/long", "/home/u/pub/long"), Errno.IO, refuses)
    const getsLonger = (h: Hand): number => resize(h, fd, 3 * PAGE_BYTES)
    file.isBad = true
    cold.cold("resize", getsLonger, Errno.IO)
    file.isBad = false
    cold.cold("resize, once it can", getsLonger, 0)
    f.isWhole(h)
  },
  "a read gets what comes before a page that the disk cannot bring": (f) =>
    readBeforeLostPages(f, false),
  "a read of a shared open file gets what comes before a page that the disk cannot bring": (f) =>
    readBeforeLostPages(f, true),
  "the disk cannot read a page of a file that is read or written"(f) {
    const PAGES = 6
    const cold = new Cold(f)
    const { h, file } = cold
    const fd = cold.try(() => make(h, "/open/long"))
    f.equal("write", fill(h, fd, PAGES * PAGE_BYTES), 0)
    const readsAll = (): number => readAt(h, fd, 0, PAGES * PAGE_BYTES)
    cold.cold("the first pages", () => readAt(h, fd, 0, 2 * PAGE_BYTES), 0)
    file.isBad = true
    cold.gives("a read that comes to one", readsAll, 0)
    f.equal("the bytes before it", moved(h), 2 * PAGE_BYTES)
    cold.cold("a read", readsAll, Errno.IO)
    cold.cold("a write into one", () => fillAt(h, fd, 100, 50), Errno.IO)
    cold.cold(
      "a long write that ends in one",
      () => fillAt(h, fd, 0, 4 * PAGE_BYTES + 50),
      Errno.IO,
    )
    file.isBad = false
    cold.cold("a read, once it can", readsAll, 0)
    f.equal("all bytes", moved(h), PAGES * PAGE_BYTES)
    cold.near.forget()
    cold.lose()
    // A question that nobody answers would keep the next call waiting.
    for (const [what, call] of Object.entries({
      "a read": readsAll,
      "another read": readsAll,
      "a write into one": () => fillAt(h, fd, 100, 50),
      "another write into one": () => fillAt(h, fd, 100, 50),
    })) {
      cold.gives(`${what}, when the disk is gone`, call, Errno.IO)
      f.equal(`${what}, waits when the disk is gone`, cold.parks, 0)
    }
    f.isWhole(h)
  },
  "the disk is gone before the call or while it waits"(f) {
    const cold = new Cold(f)
    const { h } = cold
    cold.near.forget()
    cold.gives(
      "while it waits",
      (h) => stat(h, "/home/u/pub"),
      Errno.IO,
      () => cold.lose(),
    )
    f.equal("waits", cold.parks, 1)
    for (const path of ["/home/u/new", "/home/u/newer", "/new"]) {
      cold.gives(`mkdir ${path}`, (h) => mkdir(h, path), Errno.IO)
      f.equal(`waits for ${path}`, cold.parks, 0)
    }
    cold.gives("a name that is in memory", (h) => stat(h, "/open"), 0)
    f.isWhole(h)
  },
  "a memfd gets its descriptor only after a free inode arrives"(f) {
    const cold = new Cold(f)
    const { h, words, question } = cold
    const free = words[Head.INODE_FREE]!
    const high = words[Head.INODE_HIGH]!
    words[Head.INODE_FREE] = 0
    words[Head.INODE_HIGH] = h.world.at.inodes
    const fd = cold.try(newMemfd, () => {
      f.equal("asking for room", words[question + LoadField.FIRST], LOAD_ROOM)
      f.equal("no data pages needed", words[question + LoadField.COUNT], 0)
      words[Head.INODE_FREE] = free
      words[Head.INODE_HIGH] = high
      cold.answer()
    })
    f.equal("one wait for an inode", cold.parks, 1)
    f.isTrue("created the memory file", fd >= 0)
    f.equal("the new file accepts data", fill(h, fd, 1), 0)
    f.equal("close the file", h.world.by.close(h.task, fd), 0)
    f.isWhole(h)
  },
  "names and rows that never come end the call"(f) {
    const cold = new Cold(f)
    cold.near.forget()
    const nothing = (): void => cold.answer()
    cold.gives("names", (h) => stat(h, "/home/u/pub"), Errno.NOMEM, nothing)
    f.equal("so many questions", cold.parks, 4096)
    const crowded = new Cold(f)
    const { h, words } = crowded
    // As if every row were in use.
    const [free, high] = [words[Head.INODE_FREE]!, words[Head.INODE_HIGH]!]
    words[Head.INODE_FREE] = 0
    words[Head.INODE_HIGH] = h.world.at.inodes
    const without = (h: Hand): number => mkdir(h, "/open/another")
    crowded.gives("rows", without, Errno.NOSPC, () => crowded.answer())
    f.equal("so many questions for rows", crowded.parks, 64)
    words[Head.INODE_FREE] = free
    words[Head.INODE_HIGH] = high
    f.isWhole(h)
  },
  "somebody else's question is answered before the call asks its own"(f) {
    const cold = new Cold(f)
    const leave = (errno: number) => (): void => {
      // The first answer is for a call that a signal has ended.
      if (cold.parks === 1) return cold.answer(errno)
      cold.serve()
    }
    for (const errno of [0, -Errno.IO]) {
      cold.near.forget()
      cold.leaveAsked(1)
      cold.gives(`after ${errno}`, (h) => stat(h, "/home/u/pub"), 0, leave(errno))
      f.isTrue("it asked for its own", cold.parks > 1)
    }
    f.isWhole(cold.h)
  },
  async "everybody looks again when the disk Worker is gone, also one that it has taken off the list"(
    f,
  ) {
    const h = new Hand(false)
    askDisk(h)
    const [listed, taken] = [secondThread(h), secondThread(h)]
    for (const task of [listed, taken]) readsFromDisk(h, task)
    const loss = new DiskLoss(h, listed, taken)
    await h.world.kernel.endDiskWaits()
    f.equal("what is not done", loss.notDone(h).join("; "), "")
    f.isWhole(h)
  },
  "a thread gets no answer that was for the one that had its number before"(f) {
    const PAGES = 4
    const cold = new Cold(f)
    const { h, near, question, words } = cold
    const fd = cold.try(() => make(h, "/open/long"))
    f.equal("write", fill(h, fd, PAGES * PAGE_BYTES), 0)
    const readsAll = (): number => readAt(h, fd, 0, PAGES * PAGE_BYTES)
    const calls: readonly Asking[] = [
      { what: "stat", call: () => stat(h, "/home/u/pub") },
      { what: "mkdir", call: () => mkdir(h, "/home/u/pub/new") },
      { what: "a write into a page", call: () => fillAt(h, fd, 100, 50) },
      { what: "a read", call: readsAll, brings: PAGES },
      { what: "a read with a page in memory", call: readsAll, there: 1, brings: PAGES },
    ]
    for (const { what, call, there = 0, brings } of calls) {
      const begins = (): void => {
        near.forget()
        if (there > 0) cold.gives("what is there", () => readAt(h, fd, 0, there * PAGE_BYTES), 0)
      }
      begins()
      const left = new Int32Array(LoadField.WORDS)
      cold.gives(`${what}, of the first thread`, call, there > 0 ? 0 : Errno.IO, () => {
        cold.answer(-Errno.IO)
        left.set(words.subarray(question, question + LoadField.WORDS))
      })
      begins()
      // The first one is ended while it waits, and so it doesn't take the answer away.
      words.set(left, question)
      cold.gives(what, call, 0)
      f.isTrue(`${what}: it asked the disk nothing`, cold.parks > 0)
      if (brings === undefined) continue
      f.equal(`${what}: bytes`, moved(h), brings * PAGE_BYTES)
      // The old request can also finish while the next read waits for the row to become available.
      begins()
      words.set(left, question)
      words[question + LoadField.STATE] = LoadState.ASKED
      cold.gives(`${what} after a late error`, call, 0, () => {
        if (cold.parks === 1) return cold.answer(-Errno.IO)
        cold.serve()
      })
      f.isTrue(`${what}: it never asked for its own pages`, cold.parks > 1)
      f.equal(`${what}: bytes after a late error`, moved(h), brings * PAGE_BYTES)
    }
    f.isWhole(h)
  },
  "a write that waited for a save still ignores the previous thread's disk error"(f) {
    const cold = new Cold(f)
    const { h } = cold
    const path = "/open/long"
    const fd = cold.try(() => make(h, path))
    f.equal("write", fill(h, fd, PAGE_BYTES), 0)
    const inode = openRow(f, h, path, fd)
    cold.near.forget()
    cold.fillUp(true)
    cold.leaveAsked(inode)
    cold.gives(
      "overwrite",
      () => fillAt(h, fd, 1, FEW_BYTES),
      0,
      () => {
        if (cold.parks === 1) {
          f.isTrue("the first wait is for a save", cold.isToSave)
          cold.answer(-Errno.IO)
        }
        cold.serve()
      },
    )
    f.isTrue("no request for the missing page after saving", cold.parks > 1)
    f.isWhole(h)
  },
  "a save is waited for whose number would say that there is nothing to save"(f) {
    const cold = new Cold(f)
    const { h, words } = cold
    const fd = cold.try(() => make(h, "/open/long"))
    for (const [what, call] of Object.entries({
      fsync: () => save(h, fd),
      sync: () => saveAll(h),
    })) {
      f.equal(`${what}: write`, fill(h, fd, FEW_BYTES), 0)
      // So many saves have been asked for, and all of them are done.
      words[Head.SYNC_WANT] = -1
      words[Head.SYNC_DONE] = -1
      cold.gives(what, call, 0)
      f.equal(`${what}: waits`, cold.parks, 1)
      f.equal(`${what}: pages that are not saved`, words[Head.DIRTY_PAGES], END)
    }
    f.isWhole(h)
  },
  "more files than there are rows, and more unsaved pages than there is room for"(f) {
    const ROWS = 256
    const cold = new Cold(f, { rows: ROWS, pages: 128 })
    const { h } = cold
    let waits = 0
    const makes = (what: string, call: (h: Hand) => number, want: number): void => {
      cold.gives(what, call, want)
      waits += cold.parks
    }
    makes("a directory for them", (h) => mkdir(h, "/many"), 0)
    for (let i = 0; i < 3 * ROWS; i++) {
      if (i % 32 === 0) makes(`directory ${i}`, (h) => mkdir(h, `/many/${i >> 5}`), 0)
      makes(`file ${i}`, (h) => symlink(h, `text ${i}`, `/many/${i >> 5}/${i}`), 0)
    }
    f.isTrue("it waited for rows", waits > 0)
    // A second name needs a row for itself and none for a file.
    makes("a file with many names", (h) => symlink(h, "text", "/first"), 0)
    for (let i = 0; i < 2 * ROWS; i++)
      makes(`name ${i}`, (h) => link(h, "/first", `/many/${i >> 5}/name${i}`), 0)
    cold.gives("its text", (h) => readlink(h, "/first"), 0)
    f.equal("its names", h.look("/first", { nofollow: true }).nlink, 2 * ROWS + 1)
    waits = 0
    const fd = cold.try((h) => make(h, "/open/long"))
    for (let i = 0; i < 64; i++) {
      makes(`write ${i}`, (h) => fill(h, fd, 5 * PAGE_BYTES), 0)
      f.equal(`its count ${i}`, moved(h), 5 * PAGE_BYTES)
    }
    f.isTrue("it waited for pages", waits > 0)
    f.equal("the size", cold.look("/open/long").size, 64 * 5 * PAGE_BYTES)
    cold.cold("a text that has left", (h) => readlink(h, "/many/3/100"), 0)
    f.isWhole(h)
  },
  "a long read asks the disk no more often than it has to"(f) {
    for (const run of [8, 24, Infinity]) {
      for (const pages of [16, 64, 128, 1024]) {
        const cold = new Cold(f, { pages: 4096 })
        const { h } = cold
        const bytes = pages * PAGE_BYTES
        const fd = cold.try(() => make(h, "/open/long"))
        const program = new Program(h, Math.ceil((BUFFER + bytes) / WASM_PAGE))
        const questions: { first: number; count: number }[] = []
        program.onPark = () => {
          const [first, count] = [LoadField.FIRST, LoadField.COUNT].map(
            (field) => cold.words[cold.question + field]!,
          ) as [number, number]
          if (cold.isAsked) questions.push({ first, count })
          cold.serve()
        }
        const chunk = Math.min(run, pages)
        // From the end to the start, so that no run lies behind the one before it.
        for (let from = (Math.ceil(pages / chunk) - 1) * chunk; from >= 0; from -= chunk) {
          program.list([BUFFER, (Math.min(from + chunk, pages) - from) * PAGE_BYTES])
          f.equal("write", program.writeAt(fd, from * PAGE_BYTES), 0)
          cold.near.disk.commit()
        }
        cold.near.forget()
        questions.length = 0
        program.list([BUFFER, bytes])
        f.equal("read", program.readAt(fd, 0), 0)
        f.equal("its count", program.moved, bytes)
        const inVain = questions.filter(({ first, count }, index) => {
          const isAgain = index > 0 && first <= questions[index - 1]!.first
          return isAgain || count < Math.min(pages - first, PAGES_AT_ONCE)
        })
        const what = `${pages} pages, ${chunk} in a row`
        f.isTrue(`${what}: it asks`, questions.length > 0)
        f.equal(`${what}: questions for a page again or for too few`, JSON.stringify(inVain), "[]")
        f.isWhole(h)
      }
    }
  },
  // The pages push each other out of memory then.
  "a read ends when there is room for hardly any page, and the full disk takes nothing"(f) {
    const PAGES = 12
    const reads = {
      "two pages": [0, 2 * PAGE_BYTES],
      "two pages from the middle of one": [FEW_BYTES, 2 * PAGE_BYTES],
      "a long one": [0, PAGES * PAGE_BYTES],
      "a long one from the middle of a page": [FEW_BYTES, (PAGES - 1) * PAGE_BYTES],
      "more than there is": [PAGE_BYTES + FEW_BYTES, PAGES * PAGE_BYTES],
    } as const
    const makeRead = (isInMemory: boolean, left: number, name: keyof typeof reads): void => {
      const [from, bytes] = reads[name]
      const count = Math.min(bytes, PAGES * PAGE_BYTES - from)
      for (const isAtPosition of [false, true]) {
        const { cold, program, fd, waits } = crowded(f, PAGES, left, isInMemory)
        const how = isAtPosition ? "read" : "pread"
        const what = `${how} of ${name}, ${isInMemory ? "in memory" : "on the disk"}, ${left} left`
        f.equal(`${what}: seek`, program.seek(fd, from, Whence.SET), 0)
        const serve = program.onPark
        let position = -1
        program.onPark = () => {
          position = positionOf(cold.h, fd)
          serve()
        }
        program.bytes.fill(0, BUFFER)
        program.list([BUFFER, bytes])
        f.equal(what, isAtPosition ? program.read(fd) : program.readAt(fd, from), 0)
        f.equal(`${what}: its count`, program.moved, count)
        const wrong = program.bytes
          .subarray(BUFFER, BUFFER + count)
          .findIndex((byte, at) => byte !== markOf(Math.floor((from + at) / PAGE_BYTES)))
        f.equal(`${what}: the first wrong byte`, wrong, -1)
        // The disk Worker brings all of a volume in memory for one question.
        f.isTrue(`${what}: it waited ${waits.count} times`, waits.count > 1 !== isInMemory)
        const end = isAtPosition ? from + count : from
        f.equal(`${what}: the position at its last wait`, position, isInMemory ? from : end)
        f.equal(`${what}: the position after it`, positionOf(cold.h, fd), end)
        isInRust(f, cold.h, "fd_read", "fd_pread")
        f.isWhole(cold.h)
      }
    }
    for (const isInMemory of [false, true])
      for (const left of [0, FEW_LEFT])
        for (const name of Object.keys(reads))
          makeRead(isInMemory, left, name as keyof typeof reads)
  },
  "a write ends when there is room for hardly any page, and the full disk takes nothing"(f) {
    const PAGES = 12
    const writes = {
      "two pages in part": PAGE_BYTES,
      "a long one": (PAGES - 2) * PAGE_BYTES,
    }
    for (const isInMemory of [false, true])
      for (const left of [0, FEW_LEFT])
        for (const [name, bytes] of Object.entries(writes)) {
          const { cold, program, fd, waits } = crowded(f, PAGES, left, isInMemory)
          const what = `${name}, ${isInMemory ? "in memory" : "on the disk"}, ${left} left`
          program.bytes.fill(255, BUFFER, BUFFER + bytes)
          program.list([BUFFER, bytes])
          // The full disk takes nothing, but a volume in memory has room for changes to what is there.
          f.equal(what, program.writeAt(fd, FEW_BYTES), isInMemory ? 0 : Errno.NOSPC)
          f.equal(`${what}: its count`, program.moved, isInMemory ? bytes : undefined)
          f.isTrue(`${what}: it waited ${waits.count} times`, waits.count > 0)
          const end = isInMemory ? FEW_BYTES + bytes : 0
          const wantedAt = (at: number): number =>
            at >= FEW_BYTES && at < end ? 255 : markOf(Math.floor(at / PAGE_BYTES))
          program.list([BUFFER, PAGES * PAGE_BYTES])
          f.equal(`${what}: a read after it`, program.readAt(fd, 0), 0)
          f.equal(`${what}: the count of the read`, program.moved, PAGES * PAGE_BYTES)
          const wrong = program.bytes
            .subarray(BUFFER, BUFFER + PAGES * PAGE_BYTES)
            .findIndex((byte, at) => byte !== wantedAt(at))
          f.equal(`${what}: the first wrong byte`, wrong, -1)
          isInRust(f, cold.h, "fd_pwrite", "fd_pread")
          f.isWhole(cold.h)
        }
  },
  "a write to a crowded memory volume leaves its position alone until both ends are here"(f) {
    for (let pages = 1; pages < SHORT_STEP - 3; pages++)
      overwrite(f, pages, FEW_LEFT, WriteAt.POSITION)
    // Starting inside a page makes each write touch one more page than its length.
    for (let left = FEW_LEFT; left <= 36; left += 2)
      for (let pages = SHORT_STEP - 3; pages <= SHORT_STEP + 1; pages++)
        for (const at of Object.values(WriteAt)) overwrite(f, pages, left, at)
  },
  "a write to pages that are only on the disk is one change when there is room"(f) {
    const writes = {
      "a few bytes on two pages": [PAGE_BYTES - FEW_BYTES, 2 * FEW_BYTES],
      "8 KiB from the middle of a page": [FEW_BYTES, 2 * PAGE_BYTES],
      "a long one from the middle of a page": [FEW_BYTES, 16 * PAGE_BYTES],
      // The last page is missing for the first time. Nothing has displaced the first one.
      "one page beyond a short step": [FEW_BYTES, WRITE_PAGES * PAGE_BYTES],
    } as const
    for (const [what, [from, bytes]] of Object.entries(writes)) {
      const cold = new Cold(f, { pages: 4096 })
      const { h, words } = cold
      const fd = cold.try(() => make(h, "/open/pieces"))
      const program = new Program(h, Math.ceil((BUFFER + bytes) / WASM_PAGE))
      let waits = 0
      program.onPark = () => {
        waits++
        cold.serve()
      }
      // From the end to the start, so that no page lies behind the one before it.
      const pages = Math.ceil((from + bytes) / PAGE_BYTES)
      for (let page = pages - 1; page >= 0; page--) {
        program.list([BUFFER, PAGE_BYTES])
        f.equal("write", program.writeAt(fd, page * PAGE_BYTES), 0)
        cold.near.disk.commit()
      }
      cold.near.forget()
      waits = 0
      const before = words[Head.CHANGES]!
      program.list([BUFFER, bytes])
      f.equal(what, program.writeAt(fd, from), 0)
      f.equal(`${what}: its count`, program.moved, bytes)
      f.equal(`${what}: changes`, words[Head.CHANGES]! - before, 1)
      f.isTrue(`${what}: it waited ${waits} times`, waits > 1)
      f.isWhole(h)
    }
  },
  // As on Linux: a program hears of a part only when the disk is full or can't be read.
  "one write and one read of more than memory holds go on until all is done"(f) {
    for (const { pages, words, waits } of [
      { pages: 128, words: 3_000_000, waits: MANY_WAITS },
      { pages: 4096, words: 10_000_000, waits: 1 },
    ]) {
      const bytes = words * Uint32Array.BYTES_PER_ELEMENT
      const what = `${bytes} bytes with ${pages} pages`
      const cold = new Cold(f, { pages })
      const { h } = cold
      const fd = cold.try(() => make(h, "/open/long"))
      // The long write begins in the middle of a page.
      cold.gives("a few bytes", () => fill(h, fd, FEW_BYTES), 0)
      const program = new Program(h, Math.ceil((BUFFER + bytes) / WASM_PAGE))
      let parks = 0
      program.onPark = () => {
        if (++parks > MOST_PARKS) throw new Error("it asks for ever")
        cold.serve()
      }
      const numbers = new Uint32Array(program.bytes.buffer, BUFFER, words)
      for (let i = 0; i < words; i++) numbers[i] = i
      program.list([BUFFER, bytes])
      f.equal(`${what}: write`, program.write(fd), 0)
      f.equal(`${what}: its count`, program.moved, bytes)
      f.isTrue(`${what}: it waited ${parks} times for room`, parks >= waits)
      numbers.fill(0)
      cold.near.forget()
      parks = 0
      f.equal(`${what}: read`, program.readAt(fd, FEW_BYTES), 0)
      f.equal(`${what}: the count of the read`, program.moved, bytes)
      f.isTrue(`${what}: it waited ${parks} times for the disk`, parks >= waits)
      f.equal(
        `${what}: the first wrong number`,
        numbers.findIndex((each, i) => each !== i),
        -1,
      )
      isInRust(f, h, "fd_write", "fd_pread")
      f.isWhole(h)
    }
  },
  // Its first step has less than a page for its first bytes, and two pages more because others can move its place meanwhile.
  "a long write from the middle of a page takes the pages that are left"(f) {
    const [WORDS, OTHER_FD] = [200 * 1024, 9]
    const bytes = WORDS * Uint32Array.BYTES_PER_ELEMENT
    // From one with which it has to wait to one with which it needs only one step.
    for (let left = 300; left < 700; left += 25) {
      const cold = new Cold(f, { pages: 4096 })
      const { h, words } = cold
      const what = `with ${left} pages`
      const fd = cold.try(() => make(h, "/open/long"))
      cold.gives(`${what}: a few bytes`, () => fill(h, fd, FEW_BYTES), 0)
      f.equal("dup", h.world.by.dup(h.task, fd, OTHER_FD, true, false), OTHER_FD)
      const program = new Program(h, Math.ceil((BUFFER + bytes) / WASM_PAGE))
      const numbers = new Uint32Array(program.bytes.buffer, BUFFER, WORDS)
      for (let i = 0; i < WORDS; i++) numbers[i] = i
      program.list([BUFFER, bytes])
      let taken = words[Head.PAGES_LEFT]! - left
      const giveBack = (): void => {
        words[Head.PAGES_LEFT]! += taken
        taken = 0
      }
      program.onPark = () => {
        giveBack()
        cold.serve()
      }
      words[Head.PAGES_LEFT] = left
      f.equal(`${what}: write`, program.write(fd), 0)
      f.equal(`${what}: its count`, program.moved, bytes)
      giveBack()
      numbers.fill(0)
      f.equal(`${what}: read`, program.readAt(fd, FEW_BYTES), 0)
      f.equal(
        `${what}: the first wrong number`,
        numbers.findIndex((each, i) => each !== i),
        -1,
      )
      isInRust(f, h, "fd_write", "fd_pread")
      f.isWhole(h)
    }
  },
  // Nobody saves that before the write is over.
  "a write that finds no room does not wait for what it has changed itself"(f) {
    const cold = new Cold(f, {}, FEW_PAGES)
    const { h, words } = cold
    const fd = cold.try((h) => open(h, "/open/long", Open.CREAT))
    const [one, two] = [1, 2].map((pages) => (h: Hand) => fill(h, fd, pages * PAGE_BYTES)) as [
      (h: Hand) => number,
      (h: Hand) => number,
    ]
    while (pagesWithRoom(words) > 1) cold.gives("a page", one, 0)
    f.equal("so many pages have room", pagesWithRoom(words), 1)
    cold.gives("two pages", two, 0)
    f.equal("what fits of them", moved(h), PAGE_BYTES)
    f.equal("so many pages have room then", pagesWithRoom(words), 0)
    for (const write of [one, two]) {
      cold.gives("a page too much", write, Errno.NOSPC)
      f.isTrue(`it waits for one save: ${cold.parks}`, cold.parks <= 1)
      cold.gives("the same again", write, Errno.NOSPC)
      f.equal("it waits again", cold.parks, 0)
    }
    f.isWhole(h)
  },
  "a hidden page gets EIO without another save after the store has failed"(f) {
    const cold = new Cold(f)
    const { words } = cold
    cold.near.disk.commit()
    failForGood(words)
    words[Head.FILE_STATE] = FileState.CLOSED
    cold.gives("a change after the failure", (h) => chmod(h, "/open/a", 0o600), 0)
    f.isTrue("the last save predates the change", words[Head.FULL_AT] !== words[Head.CHANGES])
    const asked = words[Head.SYNC_WANT]
    cold.gives(
      "a new directory",
      (h) => mkdir(h, "/open/after-failure"),
      Errno.IO,
      () => {
        throw new Error("a permanently failed store was asked to save")
      },
    )
    f.equal("no new ticket", words[Head.SYNC_WANT], asked)
    f.isWhole(cold.h)
  },
  "a full disk sees the last close after it saved the unlink"(f) {
    const cold = new Cold(f)
    const { h, words } = cold
    const page = new OwnPage(h.world)
    const { rust } = page
    const beside = { acts: ActsAs.Itself } as const
    const path = "/open/removed"
    const handle = rust.open(path, OpenFlag.CREAT | OpenFlag.WRITE, 0o644, beside)!
    f.isTrue("open", handle > 0)
    f.equal("write", rust.write(handle, new Uint8Array(PAGE_BYTES), 0), PAGE_BYTES)
    cold.near.disk.commit()
    f.equal("unlink while open", rust.unlink(path, beside), 0)
    cold.fillUp(false)
    const create = (h: Hand) => mkdir(h, "/open/after-close")
    cold.gives("still held", create, Errno.NOSPC)
    f.equal("no save yet", cold.parks, 0)
    queueClose(page, handle)
    f.equal("the close alone made no cut", words[Head.FULL_AT], words[Head.CHANGES])
    cold.gives("a new directory", create, 0)
    f.isTrue("the disk saw a new change", cold.parks > 0)
    f.equal("the file was freed", words[Head.DYING], 0)
    f.equal(
      "the directory exists",
      cold.try((h) => stat(h, "/open/after-close")),
      0,
    )
    f.isWhole(h)
  },
  "a full disk is asked again only when something has changed"(f) {
    const cold = new Cold(f)
    const { h, words } = cold
    const fd = cold.try((h) => make(h, "/open/long"))
    const adds: Readonly<Record<string, (h: Hand) => number>> = {
      "a write": (h) => fill(h, fd, 100),
      "a long write": (h) => fill(h, fd, 5 * PAGE_BYTES),
      "a directory": (h) => mkdir(h, "/open/d/new"),
      "a link": (h) => symlink(h, "text", "/open/d/link"),
      "a second name": (h) => link(h, "/open/a", "/open/d/a"),
      "a new file": opens("/open/d/file", Open.CREAT),
      "a longer file": (h) => resize(h, fd, 1_000_000),
      "a longer file by its path": (h) => truncate(h, "/open/long", 2_000_000),
    }
    for (const [what, add] of Object.entries(adds)) {
      cold.fillUp(false)
      cold.gives(`${what}, when nothing has changed`, add, Errno.NOSPC)
      f.equal(`${what}, waits for that`, cold.parks, 0)
      cold.fillUp(true)
      cold.gives(`${what}, when the disk looks again`, add, 0)
      f.isTrue(`${what}: it never asked`, cold.parks > 0)
      f.equal(`${what}: the disk has room again`, words[Head.FULL], 0)
    }
    const takes: typeof adds = {
      "a shorter file": (h) => resize(h, fd, 10),
      "an empty file": (h) => truncate(h, "/open/long", 0),
      "another name": (h) => rename(h, "/open/b", "/open/d/b"),
      "one name less": (h) => unlink(h, "/open/d/a"),
      "one directory less": (h) => rmdir(h, "/open/d/new"),
    }
    for (const [what, take] of Object.entries(takes)) {
      cold.fillUp(false)
      cold.gives(what, take, 0)
      f.equal(`${what}, waits for that`, cold.parks, 0)
    }
    cold.fillUp(false)
    words[Head.COMMITTING] = 1
    cold.gives("a save is on its way", (h) => mkdir(h, "/open/d/newer"), 0)
    f.isTrue("it waited for that save", cold.parks > 0)
    cold.fillUp(true)
    cold.file.isDiskFull = true
    cold.gives("something to save", (h) => chmod(h, "/open/a", 0o600), 0)
    cold.gives("there is still no room", (h) => mkdir(h, "/open/d/newest"), Errno.NOSPC)
    f.equal("it asked once", cold.parks, 1)
    f.isWhole(h)
  },
  // Each of them keeps a row in memory until it is saved, and without rows nobody can look into a directory that is on the disk.
  "after any number of renames on a full disk, a file in a directory that has left memory can be deleted"(
    f,
  ) {
    const FILES = 100
    const cold = new Cold(f, { rows: 1024 })
    const { h } = cold
    for (const directory of ["/open/d", "/open/d/deep"]) {
      cold.try((h) => mkdir(h, directory))
      for (let i = 0; i < FILES; i++)
        cold.gives(`file ${i}`, (h) => symlink(h, "text", `${directory}/${i}`), 0)
    }
    cold.near.forget()
    cold.look("/open")
    cold.file.isDiskFull = true
    cold.gives("the first one", (h) => rename(h, "/open/a", "/open/aa"), 0)
    f.isTrue("the disk takes nothing", cold.near.disk.commit() !== 0)
    let [from, to] = ["/open/aa", "/open/ab"]
    let renames = 0
    let answer = 0
    for (; answer === 0 && renames < 4 * h.world.at.dentries; renames++) {
      answer = cold.try((h) => rename(h, from, to))
      ;[from, to] = [to, from]
    }
    f.equal("the last rename", answer, Errno.NOSPC)
    f.isTrue(`renames: ${renames}`, renames > h.world.at.dentries / 2)
    cold.gives("a list needs no room", (h) => stat(h, "/open/d/nothing"), Errno.NOENT)
    f.isTrue("it had to come from the disk", cold.parks > 0)
    cold.gives("delete", (h) => unlink(h, "/open/d/50"), 0)
    cold.file.isDiskFull = false
    cold.near.disk.commit()
    cold.gives("a rename, with room again", (h) => rename(h, to, from), 0)
    f.isWhole(h)
  },
  "a signal comes while a call waits for names, and the call goes on"(f) {
    const cold = new Cold(f)
    const { h } = cold
    const program = new Program(h)
    h.world.by.setSignal(h.task, Signal.INT, SignalMode.HANDLE)
    let handled = 0
    program.place.seat.dispatch = () => {
      if (h.world.signals.claimSignal(h.task.slot) !== Signal.INT) return 0
      handled++
      return RAN
    }
    let parks = 0
    program.onPark = () => {
      if (++parks === 1) h.world.signals.kill(h.task.pid, Signal.INT)
      else cold.serve()
    }
    cold.near.forget()
    f.equal("stat", program.stat("/home/u/pub"), 0)
    f.equal("handlers that ran", handled, 1)
    f.isTrue("it waited on", parks > 1)
    f.isWhole(h)
  },
  // A Worker runs its other programs while one of them waits.
  "a socket gets the address that its program gave, however long the disk takes"(f) {
    const OWN = "/home/u/pub/socket"
    for (const isAlone of [true, false]) {
      const cold = new Cold(f)
      const { h } = cold
      const talker = new Talker(f, h)
      talker.program.onPark = () => parking.park!()
      const other = new Talker(f, h, childOf(h, h.task))
      const waits = (): void => {
        if (!isAlone) other.bind(other.socket(), inet(0))
        cold.serve()
      }
      const sockets = [Domain.UNIX, Domain.UNIX, Domain.UNIX].map((domain) => talker.socket(domain))
      const [client, server, second] = sockets as [number, number, number]
      const binds = (fd: number, path: string) => (): number => {
        const there = putAddress(talker.program.place.memory!, unix(path))
        return talker.net("bind", fd, ...there) ?? NO_ANSWER
      }
      const connects = (): number =>
        talker.connect(client, unix("/home/u/pub/nothing")) ?? NO_ANSWER
      const beside = isAlone ? "" : " beside another program"
      cold.cold(`connect to nothing${beside}`, connects, Errno.NOENT, waits)
      cold.cold(`bind${beside}`, binds(server, OWN), 0, waits)
      f.equal("its name", talker.name(server, "getsockname"), unix(OWN).join())
      cold.fillUp(true)
      cold.gives(`bind on a full disk${beside}`, binds(second, "/open/second"), 0, waits)
      f.isTrue("it waited for nothing", cold.parks > 0)
      f.isWhole(h)
    }
  },
  "the disk answers at any step of a call that waits for it, and nobody sleeps after that"(f) {
    for (const [what, [prepare, call]] of Object.entries(MISSING)) {
      const cold = new Cold(f)
      cold.try((h) => make(h, "/open/long"))
      const act = (): boolean => {
        if (!cold.isAsked && !cold.isToSave) return false
        cold.serve()
        return true
      }
      for (let steps = 0, isThrough = false; !isThrough; steps++) {
        prepare(cold)
        const { answer, hasActed } = callWith(cold, steps, call, act)
        f.equal(`${what}, after ${steps} steps`, answer, 0)
        isThrough = !hasActed
        if (steps === 0) f.isTrue(`${what}: the disk was never asked`, hasActed)
        f.equal("cut it again", resize(cold.h, 0, 0), 0)
      }
      f.isWhole(cold.h)
    }
  },
  "the disk is lost at any step of a call that waits for it, and nobody sleeps after that"(f) {
    for (const [what, [prepare, call]] of Object.entries(MISSING))
      for (let steps = 0, isThrough = false; !isThrough; steps++) {
        const cold = new Cold(f)
        cold.try((h) => make(h, "/open/long"))
        prepare(cold)
        const { answer, hasActed } = callWith(cold, steps, call, () => {
          cold.lose()
          return true
        })
        f.isTrue(`${what}, after ${steps} steps: ${answer}`, answer === 0 || answer === Errno.IO)
        isThrough = !hasActed
        if (steps === 0) f.equal(`${what}, when it is gone already`, answer, Errno.IO)
        f.isWhole(cold.h)
      }
  },
  "a call of the host that needs the disk throws with its name, because nobody there waits for it"(
    f,
  ) {
    const host = new Needy()
    const why = "needs something from the disk"
    f.equal(
      "a call",
      thrownBy(() => host.createHost()),
      `Error: create_host ${why}`,
    )
    f.equal(
      "a wait",
      thrownBy(() => host.wait(0, 0, 0, 0)),
      `Error: wait_into ${why}`,
    )
  },
  "a fragmented program loads with a full disk and hardly any free pages"(f) {
    const source = ending(37, 11 * PAGE_BYTES)
    const pages = Math.ceil(source.length / PAGE_BYTES)
    const { cold, path } = crowded(f, pages, FEW_LEFT, false, source)
    const { h } = cold
    const { task, world } = h
    const files = programsFor(world.calls)
    const by = new Unfinished(task.slot)
    const open = () => files.open(task, path, by)
    const budget = new MemoryBudget(world.kernel, () => {})
    const load = (): number => {
      const facts = untilDone(f, h, open)
      if (typeof facts === "number") return facts
      const contents = new StoredContents(files, task.slot, facts, by)
      const file = new ProgramFile(contents, NO_ADAPTER, budget)
      try {
        const head = untilDone(f, h, () => file.read(HEAD_BYTES, task))
        if (typeof head === "number") return head
        const bytes = untilDone(f, h, () => file.readAll(task))
        if (typeof bytes === "number") return bytes
        f.equal("the whole module", Buffer.compare(bytes, source), 0)
        return bytes.length
      } finally {
        file.close()
        expectProgramClosed(world.calls, facts.handle)
      }
    }
    cold.gives("the program after its header", load, source.length)
    f.isTrue("the pages came separately", cold.parks > 1)
    f.isWhole(h)
  },
  "a start waits for the names on the way to its program, and for all that is in it"(f) {
    const cold = new Cold(f)
    const { h, near } = cold
    const { task, world } = h
    const programs = programsFor(world.calls)
    const by = new Unfinished(task.slot)
    const path = "/home/u/pub/program"
    const content = Uint8Array.from({ length: 40 * PAGE_BYTES - 5 }, (_, i) => i % 251)
    world.root.put(path, content, 0o755)
    let handle = 0
    const finds = (look: () => ProgramFacts | number) => (): number => {
      const facts = untilDone(f, h, look)
      if (typeof facts === "number") return facts
      handle = facts.handle
      return facts.size
    }
    cold.cold(
      "find it",
      finds(() => programs.find(task, path, by)),
      content.length,
    )
    cold.cold(
      "open it",
      finds(() => programs.open(task, path, by)),
      content.length,
    )
    const into = new Uint8Array(content.length + 1)
    const reads = (): number => {
      into.fill(0)
      let at = 0
      for (let n = 1; n > 0; at += n) {
        n = untilDone(f, h, () => programs.read(task.slot, handle, into.subarray(at), at, by))
        if (!Number.isInteger(n) || n > into.length - at)
          throw new Error(`invalid read count: ${n}`)
        if (n < 0) return n
      }
      return at
    }
    cold.cold("read it", reads, content.length)
    f.equal("what it reads", into.join(), `${content.join()},0`)
    f.isTrue(`the disk brings few pages at once: ${cold.parks}`, cold.parks <= 4)
    near.forget()
    cold.gives("one that the disk can't bring", reads, -Errno.IO, () => cold.answer(-Errno.IO))
    programs.close(task.slot, handle, by)
    expectProgramClosed(world.calls, handle)
    f.isWhole(h)
  },
  "a parent waits for what the disk has to bring before its child has its files and its directory"(
    f,
  ) {
    const cold = new Cold(f)
    const { h } = cold
    const child = childOf(h, h.task)
    /** `there` is what the child has got then, or where it works. */
    const does = (
      what: string,
      action: FileAction,
      want: number,
      there?: string,
      park?: () => void,
    ): void => {
      cold.near.forget()
      cold.gives(what, forChild(f, child, action), want, park)
      f.isTrue(`${what}: it waited for nothing`, cold.parks > 0)
      const left = cold.words[cold.question + LoadField.STATE]
      if (chosen !== Core.TYPESCRIPT) f.equal(`${what}: the question that is left`, left, 0)
      if (there !== undefined) f.equal(`${what}: which one`, given(cold, child, action), at(there))
    }
    const at = (path: string): string => whereIs(cold, h.task, (h) => stat(h, path))
    const opens = (path: string, fd: number, oflags: number = LibcOpen.READ): FileAction => {
      return { kind: FileActionKind.OPEN, fd, path, oflags, mode: 0o600 }
    }
    const MAKES = LibcOpen.WRITE | (Open.CREAT << LibcOpen.OFLAGS_SHIFT)
    const goesTo = (path: string): FileAction => ({ kind: FileActionKind.CHDIR, path })
    // The names of a directory stay in memory while something in it is in use, so each of these is of another directory.
    does("a file", opens("/home/u/file", 5), 5, "/home/u/file")
    does("a file in the place of that", opens("/home/v/secret", 5), 5, "/home/v/secret")
    does("a new file", opens("/home/u/pub/made", 6, MAKES), 6, "/home/u/pub/made")
    does("a file that isn't there", opens("/open/nothing", 7), -Errno.NOENT)
    does("a directory", goesTo("/open/d"), 0, "/open/d")
    does("a directory from there that isn't there", goesTo("../../etc/no"), -Errno.NOENT)
    does("a file from there", opens("../../etc/passwd", 7), 7, "/etc/passwd")
    const far = "/home/u/pub/deep/er"
    const refuses = (): void => cold.answer(-Errno.IO)
    does("a directory that the disk can't bring", goesTo(far), -Errno.IO, "/open/d", refuses)
    does("the same once it can", goesTo(far), 0, far)
    f.isWhole(h)
  },
  "a start that has waited for a save goes on, also when a later save fails"(f) {
    const cold = new Cold(f)
    const { h, words } = cold
    const child = childOf(h, h.task)
    const by = new Unfinished(h.task.slot)
    const makes: FileAction = {
      kind: FileActionKind.OPEN,
      fd: 5,
      path: "/open/made",
      oflags: LibcOpen.WRITE | (Open.CREAT << LibcOpen.OFLAGS_SHIFT),
      mode: 0o600,
    }
    cold.fillUp(true)
    cold.gives("a new file on a full disk", forChild(f, child, makes, by), 5)
    f.isTrue("it waited for nothing", cold.parks > 0)
    words[Head.SYNC_ERRNO] = Errno.NOSPC
    const goes: FileAction = { kind: FileActionKind.CHDIR, path: "/open/d" }
    cold.gives("its directory", forChild(f, child, goes, by), 0)
    f.equal("it waited for that", cold.parks, 0)
    for (const [action, path] of [
      [makes, "/open/made"],
      [goes, "/open/d"],
    ] as const) {
      const wanted = whereIs(cold, h.task, (h) => stat(h, path))
      f.equal(`the child has ${path}`, given(cold, child, action), wanted)
    }
    f.isWhole(h)
  },
}
/** What TypeScript gets wrong. That core is a copy that goes when the last call is in Rust, so it stays as it is. */
const ONLY_IN_RUST: ReadonlySet<string> = new Set([
  "a full disk sees the last close after it saved the unlink",
  "a memfd gets its descriptor only after a free inode arrives",
  // TypeScript still requests a save after a permanent failure if the volume has changed.
  "a hidden page gets EIO without another save after the store has failed",
  // Only the timed Rust core can pause between the steps of a truncate.
  "a file stays in memory while it is cut by its name, even across a rename",
  // TypeScript keeps asking for one end after the other under pressure.
  "a write to a crowded memory volume leaves its position alone until both ends are here",
  // The one in TypeScript ends with a part after so many waits.
  "one write and one read of more than memory holds go on until all is done",
  "a long read asks the disk no more often than it has to",
  "a read ends when there is room for hardly any page, and the full disk takes nothing",
  "a write ends when there is room for hardly any page, and the full disk takes nothing",
  "a long write from the middle of a page takes the pages that are left",
  // The one in TypeScript gives only the error, and leaves the position where it was. So nothing is lost.
  "a read of a shared open file gets what comes before a page that the disk cannot bring",
  "after any number of renames on a full disk, a file in a directory that has left memory can be deleted",
  "a write that finds no room does not wait for what it has changed itself",
  // TypeScript drops an old answer when a program begins, which nobody does here. It takes the number 0 for nothing.
  "a thread gets no answer that was for the one that had its number before",
  "a write that waited for a save still ignores the previous thread's disk error",
  "a save is waited for whose number would say that there is nothing to save",
  // The calls of `inotify` in TypeScript come with a file of their own, which isn't loaded here. They keep the directory.
  "a watch is on what the path led to where the call began, wherever another thread goes while it waits",
])
/** The build that a page gets doesn't tell its steps. */
const isLeftOut = (name: string): boolean =>
  (name.includes("at any step") && chosen === Core.RUST) ||
  (ONLY_IN_RUST.has(name) && chosen === Core.TYPESCRIPT)

stopClock()
await chooseCore(chosen, coreFile)
await runCases(cases, isLeftOut)
