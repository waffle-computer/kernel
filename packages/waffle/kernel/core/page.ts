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
import { type Broken, newBroken } from "../abi/gate.ts"
import { causeOf, ENDLESS } from "../abi/placement.ts"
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
import { answerOf } from "./reply.ts"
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
    fd_write(fd: number, pieces: number, count: number, out: number): number
    fd_pwrite(fd: number, pieces: number, count: number, place: bigint, out: number): number
    fd_filestat_set_size(fd: number, bytes: bigint): number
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
 * the pages of a long write. The page has them in an array, so it does that itself, and they move once less. The upper half of an
 * answer is a number of `Answer` or a negative errno, and the lower one how many bytes it is.
 */
interface ByteCalls {
  read_at(caller: number, fd: number, place: number, bytes: number, how: number): bigint
  take_pages(caller: number, fd: number, place: number, bytes: number, how: number): bigint
  write_pages(caller: number, fd: number, place: number, bytes: number, how: number): bigint
}
/** In the place of a place: where the open file is. That moves on with what is written. */
export const AT_POSITION = -1
/** Above them is `TO_SAVE`, which is for a file that was opened with `O_SYNC`. The page saves by itself. */
const COUNT_BITS = 31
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
/** The call would have to wait. */
class WouldWait extends Error {}
const never = ((): never => {
  throw new Error("no call of the page comes here")
}) as WebAssembly.ImportValue

/** A word of the store that the disk Worker changes from `seen`, and notifies then. */
export interface Awaited {
  readonly at: number
  readonly seen: number
}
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
  private begin(): Instance {
    const { modules } = this
    const core = this.makeCore()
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
    const wait = ((): never => {
      this.waiting.add(this.slot)
      throw new WouldWait("the page may not wait")
    }) as WebAssembly.ImportValue
    return {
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
      of_shared: ofShared as WebAssembly.ImportValue,
      of_wall: ofWall as WebAssembly.ImportValue,
      wait_for_lock: (() => {
        this.waiting.add(this.slot)
        core.around.awaitLock()
      }) as WebAssembly.ImportValue,
      broken_pipe: (() => Errno.PIPE) as WebAssembly.ImportValue,
      // `alarm` is for programs.
      alarm_is_set: never,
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
   * For what the disk Worker still owes this step, after a call has answered `BLOCK`. `undefined` when it owes nothing: it has answered
   * by now, or the call waits for something else, or has to look again because somebody was faster.
   */
  get awaited(): Awaited | undefined {
    const { asks, w, waiting } = this
    for (const process of waiting) {
      const at = Head.LOADS + (FIRST_PROCESS_LOAD + process) * LoadField.WORDS + LoadField.STATE
      if (Atomics.load(w, at) === LoadState.ASKED) return { at, seen: LoadState.ASKED }
    }
    const ticket = asks[Asks.SAVE]!
    const seen = Atomics.load(w, Head.SYNC_DONE)
    const isSaved = ticket === NO_TICKET || ((seen - ticket) | 0) >= 0
    return isSaved ? undefined : { at: Head.SYNC_DONE, seen }
  }
  /**
   * A step of the page is over, which may have made several calls. It makes all of them again until none has to wait. So what the
   * disk has answered is for any of them, and not for the next step.
   */
  over(): void {
    for (const process of this.waiting) this.instance?.core.fileOver(process)
    this.waiting.clear()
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
  private processOf(slot: number): number {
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
  private askFor(process: number): number {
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
      const came = this.move(slot, AS_ITSELF, (calls, caller) =>
        calls.read_at(caller, fd, place + done, left, Step.WHOLE),
      )
      if (came === undefined || came < 0) return done > 0 ? done : came
      const count = came & ~NEEDS_MORE
      into.set(this.instance!.core.stage.subarray(0, count), done)
      done += count
      // It is over also when it would wait for the next page.
      if (count < Math.min(left, AREA.STAGE_BYTES)) break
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
    const room = this.move(slot, beside, (calls, caller) =>
      calls.take_pages(caller, fd, place, from.length, Step.WHOLE),
    )
    if (room === undefined || room < 0) return room
    this.instance!.core.held.add(from.subarray(0, room))
    // The page writes the rest in a new call. Reserving its position here would leave a gap.
    return this.move(slot, beside, (calls, caller) =>
      calls.write_pages(caller, fd, place, room, Step.WHOLE),
    )
  }
  /** Makes one of the calls about bytes, as `make`. */
  private move(
    slot: number,
    beside: Beside,
    call: (calls: ByteCalls, caller: number) => bigint,
  ): number | undefined {
    const process = this.prepared(slot, beside)
    if (process === undefined) return undefined
    const { core } = this.instance!
    const caller = core.caller(process)
    for (;;) {
      const reply = core.whole(() => call(core.kernel as unknown as ByteCalls, caller))
      const answer = answerOf(reply)
      if (answer === Answer.BUSY) {
        this.waiting.add(process)
        core.around.awaitLock()
        continue
      }
      if (answer === Answer.FROM_DISK || answer === Answer.STILL_ASKED) {
        this.waiting.add(process)
        return BLOCK
      }
      if (answer === Answer.NOT_HERE || answer === Answer.NEEDS) return undefined
      return answer < 0 ? answer : Number(BigInt.asUintN(COUNT_BITS, reply))
    }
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
