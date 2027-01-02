/**
 * The page's way into the core in Rust. The page calls as a program does: for a process of its own, and through the module that
 * is beside every program. So whatever a program can call, the page can call too, and nothing is written twice for it.
 *
 * In the place of a program's memory it has some room behind the tables. A memory of its own would take one of the eight fast
 * places that WebKit has for them, and the programs need those.
 *
 * And it may not sleep. A call that would have to is over at once, and the page makes it again later. When the call has done a
 * part by then, it answers that part instead, as a `write` does on Linux when a signal comes.
 *
 * While the page itself has the lock, it must defer changes in Rust. Rust would find the lock taken, and give it away to
 * take it anew. Then somebody else could come between what the page has seen and what it does about that.
 */
import { ofShared, ofWall } from "../../store/clock.ts"
import { BLOCK } from "../abi/calls.ts"
import { Whence } from "../abi/wire.ts"
import { type Broken, newBroken } from "../abi/gate.ts"
import { causeOf, ENDLESS } from "../abi/placement.ts"
import { LockTaken } from "../tables/lock.ts"
import type { Awaited } from "../tables/page-wait.ts"
import { busyAt } from "../tables/regions.ts"
import { freeIfLeft, retryIfHeld } from "./host/held.ts"
import type { TableOwner } from "./host/table-owner.ts"
import { Kind } from "../tables/kinds.ts"
import { Errno, F, isStored, PAGE_OWNER, ROOT_UID } from "../tables/layout.ts"
import { FIRST_PROCESS_LOAD } from "../tables/memory.ts"
import { Head, LoadField, LoadState } from "../tables/store.ts"
import { type Stat, Time, OUTSIDE } from "../tables/files.ts"
import { AREA, ASKED, ROOM } from "./area.ts"
import type { Filling } from "../worker/task/unfinished.ts"
import { Errno as VfsErrno, VfsErrnoError } from "../../vfs/errno.ts"
import { type CoreModules, type Imports, RustCore } from "./core.ts"
import { type Facts, factsAt, factsOfOpen } from "./facts-in-rust.ts"
import type { FactsText } from "./facts.ts"
import { type Contents, notDone } from "./host-calls.ts"
import type { PartPause } from "../shared-memory/files/contract.ts"
import type { FileImports } from "../shared-memory/files/imports.ts"
import { noPartNeeded } from "./mapped-needs.ts"
import type { SteppedResize } from "../shared-memory/files/resize.ts"
import { longOf } from "./reply.ts"
import { ActsAs, Answer, NEEDS_MORE, Step } from "./shared-numbers.ts"
import { areaOf, pagesIn, roomOf } from "./tables.ts"
import type { Waits } from "./waits.ts"

const WORD_BYTES = 4
/** In the place of a process: the page itself, as root. That process is made with the first call that asks for it. */
export const PAGE_ITSELF = -1
const NO_MASK = 0
/** The directory for a path that starts at the root anyway. */
export const FROM_ROOT = -2
/** What one call of a program can move for the page, because `data` has no more room. */
export const BYTES_AT_ONCE = AREA.STAGE_BYTES

/** The imports of a program that the page uses, by the names of the contract. All others are there too: whoever needs one adds its line. */
export interface PageCalls {
  readonly runtime_fs: {
    memfd_create(name: number, bytes: number, flags: number, out: number): number
    fd_get_seals(fd: number, out: number): number
    path_filestat_ext(
      directory: number,
      flags: number,
      path: number,
      pathBytes: number,
      out: number,
      outBytes: number,
    ): number
    fd_filestat_ext(fd: number, out: number, outBytes: number): number
    fd_flock(fd: number, operation: number): number
    fd_lock(
      fd: number,
      command: number,
      mode: number,
      whence: number,
      start: bigint,
      length: bigint,
      out: number,
    ): number
    path_create_directory_mode(
      directory: number,
      path: number,
      pathBytes: number,
      mode: number,
    ): number
    path_filestat_set_mode(
      directory: number,
      path: number,
      pathBytes: number,
      flags: number,
      mode: number,
    ): number
    path_open_mode(
      directory: number,
      follow: number,
      path: number,
      pathBytes: number,
      flags: number,
      rights: bigint,
      inheriting: bigint,
      fdFlags: number,
      mode: number,
      out: number,
    ): number
    inotify_init1(flags: number): number
    inotify_add_watch(fd: number, path: number, pathBytes: number, mask: number): number
    inotify_rm_watch(fd: number, number: number): number
  }
  readonly runtime_proc: {
    epoll_create1(flags: number): number
    epoll_ctl(epoll: number, how: number, fd: number, event: number): number
    epoll_pwait(
      epoll: number,
      events: number,
      most: number,
      timeout: bigint,
      mask: number,
      count: number,
    ): number
  }
  readonly runtime_net: {
    socket(domain: number, type: number, protocol: number, out: number): number
    bind(fd: number, address: number, bytes: number): number
    listen(fd: number, most: number): number
    accept4(fd: number, address: number, bytes: number, flags: number, out: number): number
    setsockopt(fd: number, level: number, name: number, value: number, bytes: number): number
    shutdown(fd: number, how: number): number
    sendto(
      fd: number,
      from: number,
      bytes: number,
      flags: number,
      address: number,
      addressBytes: number,
      out: number,
    ): number
    recvfrom(
      fd: number,
      into: number,
      most: number,
      flags: number,
      address: number,
      addressBytes: number,
      out: number,
      outFlags: number,
    ): number
  }
  readonly wasi_snapshot_preview1: {
    poll_oneoff(asked: number, told: number, count: number, out: number): number
    fd_close(fd: number): number
    fd_read(fd: number, pieces: number, count: number, out: number): number
    fd_allocate(fd: number, from: bigint, bytes: bigint): number
    fd_seek(fd: number, offset: bigint, whence: number, out: number): number
    fd_readdir(fd: number, to: number, room: number, cookie: bigint, out: number): number
    path_readlink(
      directory: number,
      path: number,
      pathBytes: number,
      to: number,
      room: number,
      out: number,
    ): number
    path_filestat_set_times(
      directory: number,
      follow: number,
      path: number,
      pathBytes: number,
      accessed: bigint,
      modified: bigint,
      which: number,
    ): number
    path_unlink_file(directory: number, path: number, pathBytes: number): number
    path_remove_directory(directory: number, path: number, pathBytes: number): number
    path_link(
      from: number,
      follow: number,
      path: number,
      pathBytes: number,
      to: number,
      otherPath: number,
      otherBytes: number,
    ): number
    path_symlink(
      text: number,
      textBytes: number,
      directory: number,
      path: number,
      pathBytes: number,
    ): number
    path_rename(
      from: number,
      path: number,
      pathBytes: number,
      to: number,
      otherPath: number,
      otherBytes: number,
    ): number
  }
}
/** A call of the page. Those that no program has are methods of `core`, and `slot` is the number of the page's process. */
export type PageCall = (calls: PageCalls, core: RustCore, slot: number) => number
/**
 * Calls of the module about the bytes of a file. The part beside a program copies these between its memory and the stage, or into
 * the pages of a long write. The page has them in an array, so it does that itself, and they move once less. Each answers a number of
 * `Answer` or a negative errno, and how many bytes it is in `more`.
 */
interface ByteCalls {
  read_at(caller: number, fd: number, place: number, bytes: number, how: number): number
  take_pages(caller: number, fd: number, place: number, bytes: number, how: number): number
  write_pages(caller: number, fd: number, place: number, bytes: number, how: number): number
  write(caller: number, fd: number, place: number, bytes: number, how: number): number
  truncate(caller: number, fd: number, bytes: bigint, how: number): number
  write_nothing(caller: number, fd: number, place: number, isList: number, how: number): number
  /** One number in two halves, see `longOf`. Below zero it is an answer, and the upper half is then. */
  seek(caller: number, fd: number, offset: bigint, whence: number): number
}
/** One of them, or something else that says how many bytes it is or has an answer below 0, see `PageCore.counted`. */
type ByteCall = (calls: ByteCalls, caller: number) => number
/** In the place of the rest of a write that goes to the end of the file each time. */
const NO_REST = 2 ** 32 - 1
/** In the place of a place: where the open file is. That moves on with what is written. */
export const AT_POSITION = -1
/** Above these bits is `TO_SAVE`, which is for a file that was opened with `O_SYNC`. The page saves by itself. */
const COUNT = 0x7fff_ffff
/** A path that does not leave the directory where it begins, see `core/src/rooted.rs`. */
export interface Rooted {
  /** Bits of `PathHow`. */
  readonly how: number
  /** What `Head.MOVED` was when the page has looked, for `PathHow.KEEPS_NAME`. */
  readonly moved: number
  /**
   * Where the page has seen that the path ends: the number of the directory, and the name in there. When it leads anywhere else by
   * now, or nowhere, the call answers `EAGAIN`, so that the page looks again.
   */
  readonly end?: { readonly directory: number; readonly name: string } | undefined
}
/** What the page says of a path beside its text. */
export interface AskedPath {
  /** The file that the last name has to be. With another one there the call answers `EAGAIN`, and with none that there is none. */
  readonly expected?: { readonly volume: number; readonly ino: number } | undefined
  /** Only when that file still has the contents that it had then. Otherwise the call answers `EAGAIN`. */
  readonly unchanged?: Pick<Stat, "size" | "times"> | undefined
  /** The same when anything else about it has changed, such as its mode or how many names it has. */
  readonly changed?: Pick<Stat, "times"> | undefined
  /** The row of the directory where a path without a slash begins. Somebody has it open. */
  readonly from?: number | undefined
  readonly rooted?: Rooted | undefined
}
/** What the page says beside a call. */
export interface Beside extends AskedPath {
  /** For whom it acts at the end of each path. */
  readonly acts: ActsAs
  /** The second path of a call that has two. */
  readonly other?: AskedPath | undefined
}
export const AS_ITSELF: Beside = { acts: ActsAs.Itself }
/** Where each of these is, in words from the first one. */
const Said = {
  ACTS_AS: 0,
  PATH: (AREA.ASKED - AREA.ACTS_AS) / WORD_BYTES,
  OTHER_PATH: (AREA.ASKED + AREA.ASKED_BYTES - AREA.ACTS_AS) / WORD_BYTES,
  HAS_MADE: (AREA.HAS_MADE - AREA.ACTS_AS) / WORD_BYTES,
} as const
const NOTHING_SAID: AskedPath = {}
const SAID_WORDS = Said.HAS_MADE + 1
/** What is behind a call that is about a file in a folder of the computer. The page has no part in those. */
const notHere = (() => Answer.NOT_HERE) as WebAssembly.ImportValue
/** Browsers say with a `RangeError` that they have no memory for it. */
function noCore(cause: unknown): VfsErrnoError {
  const errno = cause instanceof RangeError ? VfsErrno.ENOMEM : VfsErrno.EIO
  return new VfsErrnoError(errno, `The kernel's core can't start: ${String(cause)}`, { cause })
}
/** What `PageCore.move` has to know of a call beside what that answers. */
const Moves = {
  READS: { write: false, asks: false },
  WRITES: { write: true, asks: false },
  /** Nothing else makes the call. So when the kernel names what it needs, this asks the disk for it. */
  WRITES_ALONE: { write: true, asks: true },
} as const
type Moves = (typeof Moves)[keyof typeof Moves]
/** The call would have to wait. */
class WouldWait extends Error {}
const never = ((): never => {
  throw new Error("no call of the page comes here")
}) as WebAssembly.ImportValue

/** Which words the core keeps for the page's own steps, from the first one on. */
const Asks = { BEFORE: 0, SAVE: (AREA.ASKED_SAVE - AREA.ASKED_BEFORE) / WORD_BYTES } as const
const NO_TICKET = 0

/** What comes with the first call. */
interface Instance {
  readonly core: RustCore
  readonly calls: PageCalls
  readonly broken: Broken
  enter(slot: number): void
}
/** After a start that failed there is no other one for so long, and after each more that fails for twice as long, up to a minute. */
const FIRST_PAUSE_MS = 1000
const LONGEST_PAUSE_MS = 60_000

/** An open file gets this many bytes. The same call goes on with it when the step that makes it comes again. */
interface Resizing {
  readonly slot: number
  readonly fd: number
  readonly bytes: number
  readonly resize: SteppedResize
}

/** The system makes one and keeps it, for every part of the page that calls it. */
export class PageCore {
  /** All of the memory with the tables. What a call takes and answers is at the addresses below, and nothing else is the page's here. */
  readonly bytes: Uint8Array
  readonly view: DataView
  /** Where every call puts what it answers. A `read` or `write` has its count here. */
  readonly answer: number
  readonly path: number
  /** For a call with two paths, and for what a link says. */
  readonly otherPath: number
  readonly data: number
  /** What the page says beside its calls, for the core. */
  private readonly said: Int32Array
  /** How often the calls of this step have asked the disk Worker for something, and the ticket of the save that they wait for. */
  private readonly asks: Int32Array
  /** The store's words, so that `Head` counts from their start. */
  private readonly w: Int32Array
  private instance: Instance | undefined
  /** The process of `PAGE_ITSELF`. */
  private itself: number | undefined
  private notBefore = 0
  /** Why there was none the last time. */
  private trouble: unknown
  private pauseMs = FIRST_PAUSE_MS
  /** Whose call it is now. */
  private slot = 0
  /** Processes with a call that would have waited, in a step of the page that is not over. */
  private readonly waiting = new Set<number>()
  /** For files that programs have mapped, once the page has the buffers of these. */
  parts: FileImports | undefined
  private makeParts: ((core: RustCore) => FileImports) | undefined
  /** A long write at the position is part of the file, but the position is still behind bytes that it has left out. */
  private owed:
    | {
        readonly fd: number
        readonly caller: number
        readonly bytes: number
        readonly count: number
      }
    | undefined

  /** Who has pages for a long write that didn't use them. */
  private borrower: number | undefined
  /** Changes of size that ended before their last step. */
  private readonly halfDone: SteppedResize[] = []
  /** The change of size with which this step of the page goes on when it comes again. */
  private resizing: Resizing | undefined

  /** `onError` hears why there is no instance. Each caller handles that failure. `now` is the clock of the pauses. */
  constructor(
    readonly kernel: TableOwner,
    private readonly modules: CoreModules,
    private readonly onError: (error: unknown) => void,
    private readonly makeCore: () => RustCore = () => new RustCore(modules, kernel),
    private readonly now: () => number = () => performance.now(),
  ) {
    this.bytes = new Uint8Array(modules.tables.buffer)
    this.view = new DataView(modules.tables.buffer)
    const room = roomOf(kernel.at)
    this.answer = room + ROOM.ANSWER
    this.path = room + ROOM.PATH
    this.otherPath = room + ROOM.OTHER_PATH
    this.data = room + ROOM.DATA
    const area = areaOf(modules, kernel.at, PAGE_OWNER)
    this.said = new Int32Array(area.buffer, area.byteOffset + AREA.ACTS_AS, SAID_WORDS)
    this.asks = new Int32Array(area.buffer, area.byteOffset + AREA.ASKED_BEFORE, Asks.SAVE + 1)
    this.w = kernel.words.subarray(kernel.at.base)
    // The handlers of terminals and folders already forward to the current page core.
    kernel.mutex.onDropped ??= () => kernel.pageCore?.afterDrop?.()
  }
  /** From now on, its calls reach the bytes of mapped files. */
  serveParts(make: (core: RustCore) => FileImports): void {
    this.makeParts = make
    if (this.instance) this.parts = make(this.instance.core)
  }
  private begin(): Instance {
    const { modules } = this
    const core = this.makeCore()
    this.parts = this.makeParts?.(core)
    const imports: Imports = {}
    for (const { module, name } of core.offered) (imports[module] ??= {})[name] = notHere
    const budget = new WebAssembly.Global({ value: "i32", mutable: true }, ENDLESS)
    const broken = newBroken()
    const pages = (): number => pagesIn(modules.tables)
    const beside = core.beside(modules.tables, pages, imports, budget, this.waits(core), broken)
    const enter = (slot: number): void => {
      budget.value = ENDLESS
      beside.enter(slot)
    }
    return { core, calls: imports as unknown as PageCalls, broken, enter }
  }
  private start(): Instance | undefined {
    if (this.now() < this.notBefore) return undefined
    try {
      this.instance = this.begin()
    } catch (error) {
      this.pause()
      this.trouble = error
      this.onError(error)
    }
    return this.instance
  }
  private pause(): void {
    this.notBefore = this.now() + this.pauseMs
    this.pauseMs = Math.min(this.pauseMs * 2, LONGEST_PAUSE_MS)
  }
  /** With the instance there already, so that one that can't be made takes no process. */
  private ownProcess(): number | undefined {
    if (this.itself !== undefined) return this.itself
    if (this.now() < this.notBefore) return undefined
    const slot = this.newProcess()
    if (slot < 0) {
      this.pause()
      return undefined
    }
    this.itself = slot
    return slot
  }
  /** Or a negative errno. A file that it makes has the mode that the page says. */
  newProcess(): number {
    return this.needed.createHost(ROOT_UID, ROOT_UID, NO_MASK)
  }
  private waits(core: RustCore): Waits {
    const block = (): never => {
      this.waiting.add(this.slot)
      throw new WouldWait("the page may not wait")
    }
    const wait = block as WebAssembly.ImportValue
    const parts = (): FileImports => {
      if (!this.parts) throw new Error("the page has no shared file buffers")
      return this.parts
    }
    return {
      file_need: ((caller: number) =>
        this.parts?.need(caller) ?? noPartNeeded(core.stage)) as WebAssembly.ImportValue,
      file_take: ((caller: number, part: number) =>
        parts().take(caller, part)) as WebAssembly.ImportValue,
      file_wait: ((caller: number, part: number) => {
        const why = parts().wait(caller, part)
        return why === BLOCK ? block() : why
      }) as WebAssembly.ImportValue,
      file_finish: ((caller: number, part: number, answer: number, write: number) =>
        parts().finish(caller, part, answer, write)) as WebAssembly.ImportValue,
      wait,
      wait_once: wait,
      transfer: never,
      wait_again: never,
      renew: never,
      wait_on: wait,
      may_sleep: (() => 0) as WebAssembly.ImportValue,
      // It has no signal handlers.
      called: (() => 0) as WebAssembly.ImportValue,
      now: (() => performance.now()) as WebAssembly.ImportValue,
      told: (() => core.toldHere()) as WebAssembly.ImportValue,
      of_shared: ofShared as WebAssembly.ImportValue,
      of_wall: ofWall as WebAssembly.ImportValue,
      wait_for_lock: (() => {
        this.waiting.add(this.slot)
        core.around.awaitLock()
      }) as WebAssembly.ImportValue,
      broken_pipe: (() => Errno.PIPE) as WebAssembly.ImportValue,
      // `alarm` is for programs.
      alarm_is_set: never,
      // The page has no memory that a file could be mapped into.
      mapping_work: never,
      mapping_futex: never,
      handles: never,
      // `enter` gives each call more than it can use up.
      pause: never,
    }
  }

  /**
   * Makes a call of a program for process `slot` of the page, or for `PAGE_ITSELF`, and answers what that returns. `BLOCK` when it
   * would have to wait, and `undefined` while the page has no core, or for a file in a folder of the computer. It throws `LockTaken`
   * when somebody else has the lock. The call has done nothing then. So it belongs into `patient` or `SharedLock.again`.
   */
  make(slot: number, call: PageCall, beside: Beside = AS_ITSELF): number | undefined {
    const process = this.prepared(slot, beside)
    return process === undefined ? undefined : this.run(this.instance!, process, call)
  }
  /** The process that calls, once the instance is there and knows what the page says beside the call. */
  private prepared(slot: number, beside: Beside): number | undefined {
    if (!this.current()) return undefined
    // Before the descriptor that it is about can become another one.
    if (this.halfDone.length > 0) this.undo()
    const process = slot === PAGE_ITSELF ? this.ownProcess() : slot
    if (process !== undefined) this.say(beside)
    return process
  }
  private say(beside: Beside): void {
    const { said } = this
    said[Said.ACTS_AS] = beside.acts
    said[Said.HAS_MADE] = 0
    this.sayOf(Said.PATH, beside)
    this.sayOf(Said.OTHER_PATH, beside.other ?? NOTHING_SAID)
  }
  private sayOf(at: number, { expected, unchanged, changed, from = 0, rooted }: AskedPath): void {
    const { said, view } = this
    said[at + ASKED.FROM] = from
    said[at + ASKED.HOW] = rooted?.how ?? 0
    said[at + ASKED.INO] = expected?.ino ?? 0
    said[at + ASKED.VOLUME] = expected?.volume ?? 0
    said[at + ASKED.PARENT] = rooted?.end?.directory ?? 0
    const name = said.byteOffset + (at + ASKED.NAME) * WORD_BYTES
    said[at + ASKED.NAME_BYTES] = this.putPath(rooted?.end?.name ?? "", name)
    said[at + ASKED.MOVED] = rooted?.moved ?? 0
    view.setFloat64(said.byteOffset + (at + ASKED.LENGTH) * WORD_BYTES, unchanged?.size ?? 0, true)
    said[at + ASKED.SINCE] = unchanged?.times[Time.CONTENTS] ?? 0
    said[at + ASKED.SINCE + 1] = unchanged?.times[Time.CONTENTS + 1] ?? 0
    said[at + ASKED.CHANGED] = changed?.times[Time.CHANGED] ?? 0
    said[at + ASKED.CHANGED + 1] = changed?.times[Time.CHANGED + 1] ?? 0
  }
  /** Grows when the disk Worker has to bring something else, or to save again. */
  get asked(): number {
    return this.asks[Asks.BEFORE]!
  }
  /**
   * For what the disk Worker still owes this step, after a call has answered `BLOCK`, or else for whoever uses the mapped part that it
   * needs. `undefined` when there is no such word: the disk has answered by now, or the call waits for something else, or has to look
   * again because somebody was faster.
   */
  get awaited(): Awaited | undefined {
    const { asks, kernel, partPause: pause, w, waiting } = this
    for (const process of waiting) {
      const at = Head.LOADS + (FIRST_PROCESS_LOAD + process) * LoadField.WORDS + LoadField.STATE
      if (Atomics.load(w, at) === LoadState.ASKED) return { w, at, seen: LoadState.ASKED }
    }
    const ticket = asks[Asks.SAVE]!
    const seen = Atomics.load(w, Head.SYNC_DONE)
    const isSaved = ticket === NO_TICKET || ((seen - ticket) | 0) >= 0
    if (!isSaved) return { w, at: Head.SYNC_DONE, seen }
    const isUsed = pause !== undefined && "holder" in pause
    return isUsed ? { w: kernel.words, at: busyAt(pause.part), seen: pause.holder } : undefined
  }
  /** What the last call has to wait for before it can use a mapped part, when that isn't the disk. */
  get partPause(): PartPause | undefined {
    return this.parts?.parts.pause
  }
  /**
   * Whether the last call has to wait for a mapped part that somebody else uses, or for its buffer. It has nothing to do before that,
   * so other steps can come first.
   */
  get waitsForOthers(): boolean {
    return this.parts?.parts.waitsForOthers ?? false
  }
  /**
   * For a step that comes again after others. Answers what lets it go on with what it waits for, such as a buffer it has asked for, and
   * with a change of size that others see already.
   */
  putAside(): () => void {
    const { resizing } = this
    this.resizing = undefined
    const comeBack = this.parts?.putAllAside()
    return () => {
      this.resizing = resizing
      comeBack?.()
    }
  }
  /**
   * A step of the page is over, which may have made several calls. It makes all of them again until none has to wait. So what the
   * disk has answered is for any of them, and not for the next step.
   */
  over(): void {
    for (const process of this.waiting) this.instance?.core.fileOver(process)
    this.waiting.clear()
    this.parts?.forgetAll()
    // Not every step makes a call that sets it back.
    this.parts?.parts.forgetLook()
    this.owed = undefined
    this.endResizing()
    this.giveBack()
  }
  /** The step doesn't go on with it. */
  private endResizing(): void {
    if (this.resizing) this.halfDone.push(this.resizing.resize)
    this.resizing = undefined
  }
  /** Whether the last call has opened a file that wasn't there before. */
  get hasMade(): boolean {
    return this.said[Said.HAS_MADE] !== 0
  }
  /** The open file of the store behind a descriptor of the process. The page calls it by that. */
  handleOf(slot: number, fd: number): number {
    const { kernel } = this
    const file = kernel.file(this.processOf(slot), fd)
    const kind = kernel.fileWord(file, F.Kind)
    // A folder close awaiting delivery to the host has already given its handle back.
    if (kind === Kind.FOLDER && kernel.fileWord(file, F.Own) < 0) return 0
    return kind === Kind.FOLDER || isStored(kind) ? kernel.fileWord(file, F.Target) : 0
  }
  processOf(slot: number): number {
    return slot === PAGE_ITSELF ? this.itself! : slot
  }
  /**
   * The same for what the module offers to whoever is around it, and to no program: `call` says itself for whom. It may wait for
   * nothing but the lock.
   */
  ask<T>(call: (core: RustCore) => T | undefined): T | undefined {
    const { ready } = this
    if (ready) return call(ready)
    freeIfLeft(this)
    return undefined
  }
  /** For the page's `Kernel`, and for a call of many steps. Nobody keeps it for the next call. */
  get ready(): RustCore | undefined {
    return this.current()?.core
  }
  /** The core. Throws why there is none, and `LockTaken` when the page still has the lock itself. */
  get needed(): RustCore {
    const { ready } = this
    if (!ready) throw this.missing()
    return ready
  }
  /** For what takes no lock and changes a word of its own. So it can be done while the page has the lock. */
  get withoutLock(): RustCore {
    this.kernel.broken.mustBeWhole()
    const { forNotes } = this
    if (!forNotes) throw noCore(this.trouble)
    return forNotes
  }
  private missing(): Error {
    // No call from outside comes here in the middle of a change. So the page itself is wrong, or a change was cut short and its undo too.
    retryIfHeld(this, "make a call")
    return noCore(this.trouble)
  }
  /**
   * The answer of a call that nothing else can make. Without one it is why there is none: no core, no room for the page's process, or
   * the path is in a folder of the computer.
   */
  sure(answer: number | undefined): number {
    if (answer !== undefined) return answer
    if (!this.ready) throw this.missing()
    return this.itself === undefined ? -Errno.AGAIN : OUTSIDE
  }
  /** The page's own process, for calls that name one. Otherwise as `sure`: it throws, or it is below 0 for a moment. */
  private get self(): number {
    const process = this.current() && this.ownProcess()
    return process ?? this.sure(undefined)
  }
  /**
   * Asks the disk Worker for what the last call has needed, directly after that. `BLOCK` until it is there, and then the page makes the
   * call again. Otherwise why it can't be.
   */
  askFor(process: number): number {
    return this.asDisk(process, this.instance!.core.askOnce(process))
  }
  /** A call that can need the disk and that nothing else can make. `call` answers with a number of `Answer` or an errno. */
  needing(beside: Beside, call: (core: RustCore) => number): number {
    // Before it, because the note of what it needs is gone with the next call.
    const { self } = this
    if (self < 0) return self
    this.say(beside)
    const answer = call(this.needed)
    if (answer === Answer.NEEDS) return this.askFor(self)
    return this.sure(answer)
  }
  private asDisk(process: number, answer: number): number {
    if (answer !== Answer.NEEDS) return answer
    this.waiting.add(process)
    return BLOCK
  }
  /**
   * What is at a path, all at one moment, see `facts.ts`. `BLOCK` while the disk has to bring names, and `undefined` for `sure` while
   * the page can make no call. An errno is below 0.
   */
  look(slot: number, path: string, beside: Beside, wants?: FactsText): Facts | number | undefined {
    return this.looking(slot, beside, (core, caller) => factsAt(core, caller, path, wants))
  }
  /** The same about an open file. `EXDEV` for one of `/proc`, of which only the path can be told. */
  lookAtOpen(slot: number, fd: number, wants?: FactsText): Facts | number | undefined {
    return this.looking(slot, AS_ITSELF, (core, caller) => factsOfOpen(core, caller, fd, wants))
  }
  /** Whether an open file whose contents are elsewhere can get so many bytes, see `FilesInRust.hasRoom`. */
  hasRoom(slot: number, fd: number, bytes: number): number | undefined {
    const process = this.prepared(slot, AS_ITSELF)
    if (process === undefined) return undefined
    const answer = this.instance!.core.hasRoom(process, fd, bytes)
    return answer === Answer.NEEDS ? this.askFor(process) : answer
  }
  private looking(
    slot: number,
    beside: Beside,
    look: (core: RustCore, caller: number) => Facts | number,
  ): Facts | number | undefined {
    const process = this.prepared(slot, beside)
    if (process === undefined) return undefined
    const { core } = this.instance!
    const facts = look(core, core.caller(process))
    if (facts === Answer.NEEDS) return this.askFor(process)
    if (facts === Answer.NOT_HERE) throw notDone("look")
    return facts
  }
  /** Whether a call as the page itself has been able to get its row. */
  get hasProcess(): boolean {
    return this.itself !== undefined
  }
  /** A change has committed. Without an instance, the next holder or the next screen look with one serves the note. */
  afterDrop(): void {
    this.instance?.core.lookAfter()
  }
  /** Terminal rings and notes need no lock. They can be used even while the page has it. */
  get forNotes(): RustCore | undefined {
    return (this.instance ?? this.start())?.core
  }
  /** The ledger publishes synchronously, even when this page already holds the lock. */
  limitMemories(pages: number): void {
    const host = this.forNotes
    if (!host) throw noCore(this.trouble)
    host.limitMemories(pages)
  }
  /** Makes what the first call would have to wait for. That uses nothing of the store, so there need not be one yet. */
  makeReady(): void {
    try {
      this.instance ??= this.begin()
    } catch (cause) {
      // Retrying the same incompatible module cannot fix its imports.
      if (cause instanceof WebAssembly.LinkError || cause instanceof WebAssembly.CompileError)
        throw cause
      // Nobody needs it yet, and a start that ends before never does. The first call tries again, and says why it fails.
    }
  }
  /** Every call that takes the lock comes through here, and none is made with broken tables. */
  private current(): Instance | undefined {
    this.kernel.broken.mustBeWhole()
    this.parts?.parts.forgetLook()
    if (this.kernel.mutex.held()) return undefined
    return this.instance ?? this.start()
  }
  private run(instance: Instance, slot: number, call: PageCall): number | undefined {
    const { core, calls } = instance
    this.slot = slot
    instance.enter(slot)
    try {
      const result = call(calls, core, slot)
      return result === Answer.NOT_HERE ? undefined : result
    } catch (error) {
      // The part beside a program lets no exception out, but notes it and traps.
      const cause = causeOf(instance, error)
      if (cause instanceof WouldWait) return BLOCK
      core.abandon()
      throw cause
    }
  }
  /**
   * Reads an open file from `place` on, until `into` is full or the file is at its end. Answers how many bytes came, also when it
   * would have to wait for the next ones. Otherwise as `make`, and an errno is below 0.
   */
  read(slot: number, fd: number, into: Uint8Array, place: number): number | undefined {
    let done = 0
    while (done < into.length) {
      const left = into.length - done
      const read: ByteCall = (calls, caller) =>
        this.counted(calls.read_at(caller, fd, place + done, left, Step.WHOLE))
      const came = this.move(slot, AS_ITSELF, read, Moves.READS)
      if (came === undefined || came < 0) return done > 0 ? done : came
      const count = came & ~NEEDS_MORE
      into.set(this.instance!.core.stage.subarray(0, count), done)
      done += count
      // A step also ends where the bytes are kept in another way.
      const isPart = (came & NEEDS_MORE) !== 0 && count > 0
      if (!isPart && count < Math.min(left, AREA.STAGE_BYTES)) break
    }
    return done
  }
  /**
   * Writes as many bytes at `place` as one change can, and answers how many. Nobody has the lock while the page copies them.
   * `undefined` also when the disk has to make room first. Smaller writes ask it to.
   */
  writeLong(
    slot: number,
    fd: number,
    from: Uint8Array,
    place: number,
    beside: Beside,
  ): number | undefined {
    if (this.owed) return this.goBack(this.owed)
    const take: ByteCall = (calls, caller) =>
      this.counted(calls.take_pages(caller, fd, place, from.length, Step.WHOLE))
    const room = this.move(slot, beside, take, Moves.READS)
    if (room === undefined || room < 0) return room
    const count = this.writeBorrowed(slot, fd, from.subarray(0, room), place, beside)
    if (count === undefined || place !== AT_POSITION || count <= 0 || count === room) return count
    const { core } = this.instance!
    // The kernel has kept the place for the rest, but the page writes that in a new call, which begins at the position.
    const bytes = this.view.getUint32(core.stage.byteOffset - AREA.STAGE + AREA.REST, true)
    if (bytes === NO_REST || bytes === 0) return count
    this.owed = { fd, caller: core.caller(this.processOf(slot)), bytes, count }
    return this.goBack(this.owed)
  }
  /** The kernel has lent pages for `from`. */
  private writeBorrowed(
    slot: number,
    fd: number,
    from: Uint8Array,
    place: number,
    beside: Beside,
  ): number | undefined {
    const { core } = this.instance!
    this.borrower = core.caller(this.processOf(slot))
    try {
      core.held.add(from)
      const write: ByteCall = (calls, caller) =>
        this.counted(calls.write_pages(caller, fd, place, from.length, Step.WHOLE))
      const count = this.move(slot, beside, write, Moves.WRITES)
      if (count !== undefined && count >= 0) this.borrower = undefined
      return count
    } finally {
      // Others can need the pages meanwhile. When the page comes again, it makes both calls again.
      this.giveBack()
    }
  }
  /** While somebody has the lock it stays here. The next call or the end of this turn tries it again. */
  private giveBack(): void {
    try {
      this.undo()
    } catch (error) {
      if (!(error instanceof LockTaken)) throw error
    }
  }
  private undo(): void {
    const { borrower, instance } = this
    if (!instance || this.kernel.broken.found()) return
    // A change was cut off and could not be undone. Before that no other call can be made.
    if (this.kernel.mutex.held()) return
    if (borrower !== undefined) instance.core.locked("give_pages_back", borrower)
    this.borrower = undefined
    for (;;) {
      const last = this.halfDone.at(-1)
      if (!last) return
      last.abandon()
      this.halfDone.pop()
    }
  }
  /**
   * The same for up to `BYTES_AT_ONCE`, which go over the stage. It is one step of the kernel: with a lock that is taken, or with
   * something to wait for, no byte has gone into the file. Where a file is kept in another way, the step ends before that.
   */
  write(
    slot: number,
    fd: number,
    from: Uint8Array,
    place: number,
    beside: Beside,
  ): number | undefined {
    const write: ByteCall = (calls, caller) => {
      if (from.length === 0)
        return this.counted(calls.write_nothing(caller, fd, place, Number(false), Step.WHOLE))
      // Whatever came before this try may have used the stage.
      this.instance!.core.stage.set(from)
      return this.counted(calls.write(caller, fd, place, from.length, Step.WHOLE))
    }
    const count = this.move(slot, beside, write, Moves.WRITES_ALONE)
    const resize = count === Answer.NEEDS ? this.resizeOf(slot, fd) : undefined
    if (!resize) return count
    return this.wholly(resize, () => this.writeBehindGap(resize, slot, write, beside))
  }
  private writeBehindGap(
    resize: SteppedResize,
    slot: number,
    write: ByteCall,
    beside: Beside,
  ): number | undefined {
    const attempt: ByteCall = (calls, caller) => {
      const said = resize.ready()
      return said < 0 ? said : write(calls, caller)
    }
    for (;;) {
      const errno = this.makeSteps(resize, slot, beside)
      if (errno !== 0) return errno
      const count = this.move(slot, beside, attempt, Moves.WRITES_ALONE)
      // After a whole write the page can still keep the file: somebody else may have filled the gap. So this never says that it is over.
      if (count !== Answer.NEEDS) return count
      // Somebody has changed the size meanwhile, so the gap is another one.
      resize.beginAgain()
    }
  }
  /** Directly after a call that may have asked for it. */
  private resizeOf(slot: number, fd: number): SteppedResize | undefined {
    const { core } = this.instance!
    if (this.parts) return this.parts.parts.resizeOf(core.caller(this.processOf(slot)), fd)
    noPartNeeded(core.stage)
    return undefined
  }
  /** Makes all steps of it. 0 after the last one, and otherwise as `make`. */
  private makeSteps(resize: SteppedResize, slot: number, beside: Beside): number | undefined {
    const step = (): number => resize.step()
    for (;;) {
      const more = this.move(slot, beside, step, Moves.WRITES_ALONE)
      if (more === undefined || more <= 0) return more
    }
  }
  /** The page doesn't sleep between two steps. When it has to wait, it undoes them and begins with the first one again. */
  private wholly<T>(resize: SteppedResize, work: () => T): T {
    try {
      return work()
    } finally {
      this.halfDone.push(resize)
      this.giveBack()
    }
  }
  /**
   * Gives an open file another size. A long one gets shorter in steps. When one has to wait, the page makes the same call again. That
   * begins with the first step, or goes on where it was if others can see a shorter length already.
   */
  truncate(slot: number, fd: number, bytes: number, beside: Beside): number | undefined {
    const { resizing } = this
    const isSame = resizing?.slot === slot && resizing.fd === fd && resizing.bytes === bytes
    if (resizing && isSame) return this.makeRest(resizing, beside)
    this.endResizing()
    let how: number = Step.MORE
    for (;;) {
      const cut: ByteCall = (calls, caller) =>
        this.counted(calls.truncate(caller, fd, BigInt(bytes), how))
      const more = this.move(slot, beside, cut, Moves.WRITES_ALONE)
      if (more === undefined || more <= 0) return more
      const resize = this.resizeOf(slot, fd)
      if (resize) return this.makeRest({ slot, fd, bytes, resize }, beside)
      how = Step.MORE | Step.LATER
    }
  }
  /** Makes the steps of it that are left. */
  private makeRest(change: Resizing, beside: Beside): number | undefined {
    const { resize, slot } = change
    // An exception leaves it so. After one for the lock the step comes again, and after any other it is over.
    let answer: number | undefined = BLOCK
    try {
      answer = this.makeSteps(resize, slot, beside)
      if (answer === 0) resize.end()
      // The file has its length, and every growth clears what is left behind that. So no part and no disk makes the call fail now.
      const hasFailed = answer !== undefined && answer !== BLOCK && answer < 0
      if (hasFailed && resize.hasLength) answer = 0
      return answer
    } finally {
      this.resizing = change
      if (!resize.isPublished || answer !== BLOCK) this.endResizing()
      this.giveBack()
    }
  }
  /** When somebody has the lock, the page comes here again with the same write, which is done already. */
  private goBack({ fd, caller, bytes, count }: NonNullable<PageCore["owed"]>): number {
    const { core } = this.instance!
    const calls = core.kernel as unknown as ByteCalls
    const seek = (): bigint => longOf(calls.seek(caller, fd, BigInt(-bytes), Whence.CUR), core.more)
    while (core.whole(seek) === BigInt(Answer.BUSY)) core.around.awaitLock()
    this.owed = undefined
    return count
  }
  /**
   * What the last of the calls about bytes has come to, and that is `answer`: how many bytes, or the same answer, which is below 0 then.
   * Bytes of a mapped file come or go after the call, and that makes other calls. So the count has to be read before.
   */
  private counted(answer: number): number {
    return answer < 0 ? answer : this.instance!.core.more & COUNT
  }
  /** Makes one of the calls about bytes, as `make`. */
  private move(
    slot: number,
    beside: Beside,
    call: ByteCall,
    { write, asks }: Moves,
  ): number | undefined {
    const process = this.prepared(slot, beside)
    if (process === undefined) return undefined
    const { core } = this.instance!
    const caller = core.caller(process)
    const attempt = (): number => call(core.kernel as unknown as ByteCalls, caller)
    const { parts } = this
    const by = parts?.callOf(process)
    for (;;) {
      const answer = core.whole(() => (by ? parts!.parts.through(by, attempt, write) : attempt()))
      if (answer === Answer.BUSY) {
        this.waiting.add(process)
        core.around.awaitLock()
        continue
      }
      if (answer === Answer.FROM_DISK || answer === Answer.STILL_ASKED || answer === BLOCK) {
        this.waiting.add(process)
        return BLOCK
      }
      if (answer === Answer.NEEDS && asks) return this.bringNeed(process)
      if (answer === Answer.NOT_HERE || answer === Answer.NEEDS) return undefined
      return answer
    }
  }
  /** Asks the disk, unless the kernel wants the steps of a `SteppedResize`. `NEEDS` says so. */
  private bringNeed(process: number): number {
    return (this.parts?.parts.need() ?? 0) < 0 ? Answer.NEEDS : this.askFor(process)
  }
  /**
   * Keeps the file in this row, while it waits for what `source` stands for. Answers a descriptor and one, or 0 when it waits for
   * something else by now. Otherwise as `make`, and an errno is below 0.
   */
  keep(slot: number, row: number, source: Int32Array): number | undefined {
    const process = this.prepared(slot, AS_ITSELF)
    return process === undefined ? undefined : this.instance!.core.keepWaiting(process, row, source)
  }
  /**
   * Puts up to 4 MiB of its contents into a file that waits for them. Answers the page where the next step begins, or 0 when the file
   * has them all, or waits for them no longer. Otherwise as `keep`.
   */
  fill(slot: number, filling: Filling, contents: Contents): number | undefined {
    const process = this.prepared(slot, AS_ITSELF)
    if (process === undefined) return undefined
    return this.asDisk(process, this.instance!.core.bringStep(process, filling, contents))
  }
  /**
   * Puts a path where a call can name it, and answers how long it is. As everywhere in the store, each character is one byte. Of
   * a path that is too long there is only enough to say so.
   */
  putPath(path: string, at: number = this.path): number {
    const length = Math.min(path.length, AREA.PATH_BYTES)
    for (let i = 0; i < length; i++) this.bytes[at + i] = path.charCodeAt(i)
    return length
  }
}
