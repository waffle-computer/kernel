/**
 * The kernel's core in Rust under the programs of a volume. They call as the page does, through `PageCore`: such a call never
 * sleeps, and is made again from its start when the disk Worker has answered. That Worker is in the same thread here, so nobody
 * could sleep until it does.
 */
import { BLOCK } from "../../../kernel/abi/calls.ts"
import { type CoreModules, type Imports, RustCore } from "../../../kernel/core/core.ts"
import { DiskCore, inRust } from "../../../kernel/core/disk/disk.ts"
import type { Facts } from "../../../kernel/core/facts-in-rust.ts"
import { FilesInRust } from "../../../kernel/core/files-in-rust.ts"
import { ListsInRust } from "../../../kernel/core/lists-in-rust.ts"
import { WatchesInRust } from "../../../kernel/core/watches-in-rust.ts"
import { type LaterOrder, Making } from "../../../kernel/core/making.ts"
import type { Beside, PageCore } from "../../../kernel/core/page.ts"
import { answerOf } from "../../../kernel/core/reply.ts"
import { ActsAs, Answer, Step } from "../../../kernel/core/shared-numbers.ts"
import { addressesOf, newTables, type Tables as CoreMemory } from "../../../kernel/core/tables.ts"
import { PAGE_OWNER, ROOT_UID } from "../../../kernel/tables/layout.ts"
import { FileType, Errno, type Stat } from "../../../kernel/tables/files.ts"
import { FIRST_PROCESS_LOAD, type KernelLayout } from "../../../kernel/tables/memory.ts"
import {
  Head,
  InodeField,
  LOAD_NAMES,
  LoadField,
  LoadState,
  PAGE,
  ROOM_TRIES,
} from "../../../kernel/tables/store.ts"
import { PageInRust, PageOwner } from "../../../kernel/core/page-in-rust.ts"
import { diskStart } from "../../../kernel/core/disk/parts.ts"
import { TableOwner } from "../../../kernel/core/host/table-owner.ts"
import { PageFiles } from "../../../kernel/page/page-files.ts"
import { LastCalls } from "../../../kernel/page/own/last-calls.ts"
import { transparent } from "../../kernel/core/sim.ts"
import { NO_PROGRAM } from "../../../kernel/worker/task/unfinished.ts"
import {
  type Answering,
  type Calls,
  type CoreTables,
  Ended,
  type ProgramCore,
  type Save,
  type Tables,
} from "../disk/calls.ts"
import { FileRows } from "../disk/file-rows.ts"
import { HANDLES, joinedLayout } from "../disk/sizes.ts"
import { CallWatch, type Check } from "./call-watch.ts"
import { leave, onlyWaits } from "./core.ts"
import { NAMES_MOST } from "./limits.ts"
import { completed } from "./same-file.ts"

/** The compiled core, and the number of the planted fault that counts in it, or 0. */
export interface BuiltCore {
  readonly modules: Omit<CoreModules, keyof CoreMemory>
  readonly planted: number
  /** The same core with a pause before each access. With this one the page can be ended in the middle of a call. */
  readonly paused?: WebAssembly.Module | undefined
}

/** A program in a Worker of its own, beside the page and the disk Worker. */
export const PROGRAM_OWNER = 0
const AREAS = { workers: PROGRAM_OWNER + 1, hasDisk: true } as const
const NO_MASK = 0
/** The lock is with nobody. */
const FREE = 0
/** The page acts as root everywhere. */
const AS_ITSELF: Beside = { acts: ActsAs.Itself }
/** A call that asks the disk Worker more often than this will never have all that it needs. */
const ASKS_MOST = 10_000
/** How many bits of a `LongAnswer` in `crates/kernel/abi` a ticket has. */
const TICKET_BITS = 32
/** One step that brings contents takes at most one of so many parts of all pages, as in `long_writes.rs`. */
const PARTS_OF_A_STEP = 16
/** As the page gives them to the files that it makes. */
const LateMode = { PROGRAM: 0o755, FILE: 0o644 } as const

/** What the module offers to whoever is around it, and to no program. */
interface Saves {
  save_all(caller: number): bigint
  saved(caller: number, ticket: number): bigint
}
type Truncate = (caller: number, fd: number, size: bigint, how: number) => bigint

/** What the module gets with its start, for the Worker of this kernel. */
const startOf = (modules: CoreModules, { at, worker }: TableOwner, planted: number) => ({
  at: { ...addressesOf(modules, at, worker), planted },
})
/** The disk Worker's instance. Whenever it has given the lock back, others can have a turn. */
class PausingCore extends RustCore {
  declare readonly kernel: WebAssembly.Exports
  constructor(modules: CoreModules, kernel: TableOwner, planted: number, onUnlocked: () => void) {
    super(modules, kernel, startOf(modules, kernel, planted))
    const pausing =
      (call: Call): Call =>
      (...given) => {
        const answer = call(...given)
        if (kernel.mutex.holder === FREE) onUnlocked()
        return answer
      }
    const calls = Object.entries(this.kernel).filter(isCallOfDisk)
    const all = calls.map(([name, call]) => [name, pausing(call)] as const)
    this.kernel = { ...this.kernel, ...Object.fromEntries(all) }
  }
}
type Call = (...given: readonly number[]) => number
/** The one that cleans up after a call that has failed comes before the error goes on, and nobody has a turn then. */
const isCallOfDisk = (entry: [string, unknown]): entry is [string, Call] =>
  typeof entry[1] === "function" && entry[0] !== "abandon"

/**
 * Ends a call when it begins to change a file for the second time and has had the lock since the first one. The page may not wait
 * for the lock, so it takes all steps of a long change like that.
 */
class SecondStep {
  isOn = false
  private readonly words: Int32Array
  private readonly rows: number
  /** By the places of their rows. */
  private readonly changing = new Set<number>()
  private readonly changed = new Set<number>()
  constructor(
    memory: WebAssembly.Memory,
    private readonly kernel: TableOwner,
  ) {
    this.words = new Int32Array(memory.buffer)
    this.rows = kernel.at.base + kernel.at.inode + InodeField.SEQ
  }
  readonly look = (_site: number, address: number): void => {
    const { words, rows, kernel, changing, changed } = this
    if (!this.isOn) return
    if (kernel.mutex.holder === FREE) {
      changing.clear()
      changed.clear()
      return
    }
    const place = (address >>> 2) - rows
    const isRow = place % InodeField.WORDS === 0 && place > 0 && place + rows < this.end
    if (!isRow) return
    const isChanging = (words[place + rows]! & 1) !== 0
    if (isChanging === changing.has(place)) return
    if (!isChanging) return void changing.delete(place)
    if (changed.has(place)) this.stop()
    changing.add(place)
    changed.add(place)
  }
  /** Whoever tidies up after that goes on to the end. */
  private stop(): never {
    this.isOn = false
    throw new Ended()
  }
  private get end(): number {
    const { at } = this.kernel
    return at.base + at.dentry
  }
}

/**
 * Emptying a long file takes several steps, and so does making another program of one. A program gives the lock back after each, and
 * the page doesn't. Whoever does it can be ended between two of them.
 */
class SteppedCore extends RustCore {
  declare readonly kernel: WebAssembly.Exports
  /** Comes between two steps of a program. */
  afterStep: (() => void) | undefined
  private readonly secondStep: SecondStep | undefined
  /** Programs and the page's own calls share one process with the page's exact file modes. */
  readonly slot: number
  constructor(
    modules: CoreModules,
    kernel: TableOwner,
    { planted, paused }: Omit<BuiltCore, "modules">,
  ) {
    const secondStep = paused && new SecondStep(modules.tables, kernel)
    const start = startOf(modules, kernel, planted)
    const sim = { ...transparent(modules.tables, () => {}), pause: secondStep?.look }
    super(
      paused ? { ...modules, kernel: paused } : modules,
      kernel,
      secondStep ? { ...start, sim: sim as unknown as Imports[string] } : start,
    )
    this.secondStep = secondStep
    this.slot = super.createHost(ROOT_UID, ROOT_UID, NO_MASK)
    if (this.slot < 0) throw new Error(`the page cannot start its process: ${this.slot}`)
    const cut = this.kernel.truncate as unknown as Truncate
    const truncate: Truncate = (caller, fd, size, how) => {
      if ((how & Step.LATER) !== 0) this.afterStep?.()
      return cut(caller, fd, size, how)
    }
    this.kernel = { ...this.kernel, truncate }
  }
  get endsAfterStep(): boolean {
    return this.secondStep?.isOn ?? false
  }
  set endsAfterStep(isEnded: boolean) {
    if (!this.secondStep) throw new Error("this core can't be ended in the middle of a call")
    this.secondStep.isOn = isEnded
  }
  /** It is there already. */
  override createHost(): number {
    return this.slot
  }
}
/** For what Rust leaves, and `FilesInRust` then does in another way, so that its answer would not show it. */
class PageAlone extends PageInRust {
  readonly watch: CallWatch
  readonly stepped: SteppedCore
  constructor(
    owner: TableOwner,
    modules: CoreModules,
    built: Omit<BuiltCore, "modules">,
    check: Check,
  ) {
    onlyWaits(owner)
    const core = new SteppedCore(modules, owner, built)
    const fail = (error: unknown): never => {
      throw error
    }
    super(owner, modules, fail, () => core)
    this.stepped = core
    const question = Head.LOADS + (FIRST_PROCESS_LOAD + core.slot) * LoadField.WORDS
    this.watch = new CallWatch(owner, question, check)
  }
  /** Without an answer it becomes a short one. */
  override writeLong(...of: Parameters<PageCore["writeLong"]>): number | undefined {
    const count = super.writeLong(...of)
    if (count === undefined) this.watch.leftLongWrite()
    return count
  }
}
/** The page's calls on the page's own host, or on the one that a Worker with this number has. */
function pageFor(
  owner: number,
  { memory, at }: Tables,
  make: (kernel: TableOwner) => PageAlone,
): PageAlone {
  if (owner === PAGE_OWNER) {
    const { page } = new PageOwner(memory, at, undefined, make)
    if (!(page instanceof PageAlone)) throw new Error("missing volume call observer")
    return page
  }
  const kernel = new TableOwner(memory, at, owner)
  // Nobody can have the lock while a call is made, or it would never be free.
  kernel.mutex.mayPark = false
  const page = make(kernel)
  kernel.pageCore = page
  return page
}

/** The same bytes with others behind them, which nobody writes. */
function lengthened(bytes: Uint8Array, length: number): Uint8Array {
  if (bytes.length === length) return bytes
  const all = new Uint8Array(length)
  all.set(bytes)
  return all
}
/**
 * A program in a thread of its own counts how often its call has asked, and hears where it waits why something can't be brought. Only
 * the page's count is in the tables. Here the calls of such a program begin anew each time, so this does both in its place, as `ask`
 * and `is_brought` in `needs.rs` do.
 */
class AsksOfProgram {
  private count = 0
  private isDue = false
  /** An ended program had this row before, and has asked something that is not answered yet. */
  isOfAnother = false
  private readonly words: Int32Array
  constructor(
    { memory, at }: Tables,
    /** The row in which the program asks. */
    private readonly question: number,
  ) {
    this.words = new Int32Array(memory, at.base * Int32Array.BYTES_PER_ELEMENT)
  }
  /** It needs something more. Below 0 when it has asked too often. */
  ask(): number {
    const isForNames = this.isIn(LoadState.ASKED) && this.word(LoadField.FIRST) === LOAD_NAMES
    const [most, errno] = isForNames ? [NAMES_MOST, -Errno.NOMEM] : [ROOM_TRIES, -Errno.NOSPC]
    if (this.count >= most) return errno
    this.count++
    this.isDue = !this.isOfAnother
    return 0
  }
  /** Before each try of a call: what the disk Worker has said to its last question, once. 0 or -errno. */
  hear(): number {
    const { isDue } = this
    this.isDue = false
    this.isOfAnother = this.isIn(LoadState.ASKED)
    if (!isDue || !this.isIn(LoadState.DONE)) return 0
    const errno = this.word(LoadField.ERRNO)
    // Rows full of changes that the disk doesn't take are no lack of memory.
    const full = Atomics.load(this.words, Head.FULL)
    return errno === -Errno.NOMEM && full !== 0 ? -full : errno
  }
  over(): void {
    this.count = 0
    this.isDue = false
  }
  private isIn(state: LoadState): boolean {
    return this.word(LoadField.STATE) === state
  }
  private word(field: LoadField): number {
    return Atomics.load(this.words, this.question + field)
  }
}

/** A name in an open directory, and where the next one is found. */
export interface Listed {
  readonly name: string
  readonly cookie: number
}
/** How far the contents of a file have come. */
interface Bringing {
  readonly file: number
  /** The page where the next step begins. */
  first: number
}

export class CallsInRust implements Calls {
  /** A call waits for a page or a name. The question is in the tables. */
  isWaiting = false
  /** That call is being made again. What the disk has answered is for it alone. */
  private isGoingOn = false
  /** What it waits for is not a page or a name but a save, which makes room. */
  private isForRoom = false
  /** The contents that a call brings which waits. */
  private bringing: Bringing | undefined
  private readonly kernel: TableOwner
  private readonly core: SteppedCore
  private readonly page: PageAlone
  readonly pageFiles: PageFiles
  private readonly files: FilesInRust
  private readonly lists: ListsInRust
  private readonly watches: WatchesInRust
  private readonly rows: FileRows
  /** The process that makes the calls. */
  private readonly slot: number
  private readonly watch: CallWatch
  /** Only for a caller that isn't the page. */
  private readonly asks: AsksOfProgram | undefined
  private readonly opened = new Set<number>()

  constructor(
    private readonly tables: Tables,
    modules: CoreModules,
    built: Omit<BuiltCore, "modules">,
    private readonly disk: Answering,
    check: Check,
    owner: number,
  ) {
    const page = pageFor(owner, tables, (kernel) => new PageAlone(kernel, modules, built, check))
    this.page = page
    this.kernel = page.kernel
    this.pageFiles = new PageFiles(page.files, new LastCalls(Infinity))
    this.core = page.stepped
    this.slot = this.core.slot
    this.watch = page.watch
    this.files = new FilesInRust(this.page, this.slot)
    this.lists = new ListsInRust(this.page)
    this.watches = new WatchesInRust(this.page, this.slot)
    this.rows = new FileRows(tables)
    if (owner !== PAGE_OWNER) this.asks = new AsksOfProgram(tables, this.watch.question)
  }
  set afterStep(step: () => void) {
    this.core.afterStep = step
  }
  get endsAfterStep(): boolean {
    return this.core.endsAfterStep
  }
  set endsAfterStep(isEnded: boolean) {
    this.core.endsAfterStep = isEnded
  }

  // ---- Waiting for the disk Worker ----

  /** Makes a call until the disk Worker has brought all that it needs. */
  private made<T>(name: string, call: () => T | undefined, waitsForRoom = false): T | number {
    for (let asks = 0; asks < ASKS_MOST; asks++) {
      const refusal = this.asks?.hear() ?? 0
      const answer =
        refusal === 0 ? this.watch.made(name, () => call() ?? this.putOff(name)) : refusal
      if (answer !== BLOCK) {
        this.over()
        return answer
      }
      const tired = this.asks?.ask() ?? 0
      if (tired !== 0) {
        this.over()
        return tired
      }
      if (!this.bring(waitsForRoom)) return -Errno.AGAIN
    }
    return this.watch.made(name, () => {
      throw new Error("it asks the disk Worker without end")
    })
  }
  /** A call about bytes waits first for what an ended program has asked in this row. No other call may be left to TypeScript. */
  private putOff(name: string): typeof BLOCK {
    return this.asks?.isOfAnother ? BLOCK : leave(name)
  }
  /** What the last call needs. False when that comes later. */
  private bring(waitsForRoom: boolean): boolean {
    if (!this.watch.isAsked) return this.makeRoom(waitsForRoom)
    // There is one place to ask in, and another program waits there.
    if (this.isWaiting) return false
    this.isWaiting = !this.disk.serve()
    return !this.isWaiting
  }
  /** The call has asked for a save. When nobody can make one now, it waits or fails. */
  private makeRoom(waitsForRoom: boolean): boolean {
    if (this.disk.save() !== undefined) return true
    if (waitsForRoom && !this.isWaiting) {
      this.isWaiting = true
      this.isForRoom = true
      return false
    }
    this.over()
    return false
  }
  /** What the disk Worker has answered is of no use to the next call. */
  private over(): void {
    if (this.isWaiting) return
    this.asks?.over()
    if (!this.isGoingOn) this.watch.made("over", () => this.page.over())
  }
  /** Nothing can be brought for it, and the next save may make room. */
  get waitsForSave(): boolean {
    return this.isWaiting && this.isForRoom
  }
  private get isAnswered(): boolean {
    return this.isForRoom ? this.watch.isSaveOver : !this.watch.isAsked
  }
  answered(goOn: () => void): void {
    if (!this.isWaiting || !this.isAnswered) return
    this.isWaiting = false
    this.isForRoom = false
    this.isGoingOn = true
    goOn()
    this.isGoingOn = false
    this.over()
  }

  /** Whoever waits is ended, and its next call is another one. The question stays, and the disk Worker may still answer it. */
  giveUp(): void {
    this.isWaiting = false
    this.isForRoom = false
    this.bringing = undefined
    this.over()
  }

  save(): Save {
    const answer = this.ask("save_all", (saves, caller) => saves.save_all(caller))
    if (answer <= 0n) return { ticket: undefined, result: Number(answer) }
    this.watch.waitsForSave("save_all")
    return { ticket: Number(BigInt.asIntN(TICKET_BITS, answer)), result: 0 }
  }
  saved(ticket: number): number {
    return Number(
      this.ask("saved", (saves, caller) => BigInt(answerOf(saves.saved(caller, ticket)))),
    )
  }
  /** What it answers, or -errno. Below those are the numbers of `Answer`, and none of them may come here. */
  private ask(name: string, call: (saves: Saves, caller: number) => bigint): bigint {
    return this.watch.made(name, () => {
      const answer = this.page.ask((core) =>
        core.whole(() => call(core.kernel as unknown as Saves, core.caller(this.slot))),
      )
      if (answer === undefined) return leave(name)
      if (answer <= Answer.NOT_YET) throw new Error(`it answers ${answer}`)
      return answer
    })
  }

  // ---- Files whose contents are elsewhere ----

  // A page makes its programs and time zones with such lists too.
  install(path: string, source: Int32Array, size: number): number {
    return this.later("install", { path, source, size, mode: LateMode.PROGRAM, isOfImage: true })
  }
  pend(path: string, source: Int32Array, size: number): number {
    return this.later("pend", { path, source, size, mode: LateMode.FILE })
  }
  private later(name: string, order: Omit<LaterOrder, "kind">): number {
    return this.made(name, () => this.lists.now({ kind: Making.LATER, ...order }))
  }
  fill(handle: number, bytes: Uint8Array): number {
    const waiting = this.made("fill", () => this.files.statOpen(handle))
    if (typeof waiting === "number") return waiting
    if (waiting.aux === 0) return 0
    const { bringing } = this
    const going = bringing?.file === waiting.ino ? bringing : { file: waiting.ino, first: 0 }
    this.bringing = going
    let next = this.fillStep(waiting, bytes, going)
    while (next > 0) {
      going.first = next
      next = this.fillStep(waiting, bytes, going)
    }
    // The same call goes on there later.
    if (!this.isWaiting) this.bringing = undefined
    return next
  }
  /** A single call by a competing filler. The caller can stop between any two steps. */
  fillPart({ row, ino, source }: Stat, bytes: Uint8Array, first: number): number {
    const filling = { row, file: ino, program: NO_PROGRAM, first }
    return this.made("fill", () => this.files.fill(filling, { bytes, source }), true)
  }
  /** Each step has to know how long the contents are. Only the last one hears that some are missing. */
  private fillStep(waiting: Stat, given: Uint8Array, { first }: Bringing): number {
    const most = this.tables.at.pages / PARTS_OF_A_STEP
    const canBeLast = (first + most) * PAGE >= given.length
    const bytes = canBeLast ? given : lengthened(given, waiting.size)
    return this.fillPart(waiting, bytes, first)
  }

  // ---- Files and names ----

  open(path: string, flags: number, mode: number): number {
    try {
      const handle = this.made("open", () => this.files.open(path, flags, mode, AS_ITSELF))
      if (handle > 0) this.opened.add(handle)
      return handle
    } catch (error) {
      if (error instanceof Ended) this.closeLeftOver()
      throw error
    }
  }
  /** Whoever was ended while it emptied a file had that file open already, and its process would close it now. */
  private closeLeftOver(): void {
    const { kernel, page, slot, opened } = this
    for (let fd = 0; fd <= HANDLES; fd++) {
      if (kernel.file(slot, fd) < 0 || opened.has(page.handleOf(slot, fd))) continue
      this.made("close", () =>
        page.make(slot, ({ wasi_snapshot_preview1: wasi }) => wasi.fd_close(fd)),
      )
    }
  }
  close(handle: number): number {
    this.opened.delete(handle)
    return this.made("close", () => this.files.close(handle))
  }
  read(handle: number, into: Uint8Array, at: number): number {
    return this.made("read", () => this.files.read(handle, into, at))
  }
  write(handle: number, from: Uint8Array, at: number): number {
    return this.made("write", () => this.files.write(handle, from, at))
  }
  truncate(handle: number, length: number): number {
    return this.made("truncate", () => this.files.truncate(handle, length))
  }
  size(handle: number): number {
    const found = this.made("size", () => this.files.statOpen(handle))
    if (typeof found === "number") throw new Error(`cannot read the size of ${handle}: ${found}`)
    return found.size
  }
  names(handle: number): string[] | number {
    return this.made<string[] | number>("readdir", () => {
      const names: string[] = []
      const result = this.files.readdir(handle, 0, (name) => {
        names.push(name)
        return true
      })
      return result === 0 ? names : result
    })
  }
  /** At most so many names behind this place, as a program hears them that goes on later. */
  namesBehind(handle: number, cookie: number, most: number): readonly Listed[] | number {
    return this.made<readonly Listed[] | number>("readdir", () => {
      const names: Listed[] = []
      const result = this.files.readdir(handle, cookie, (name, _ino, _type, next) => {
        if (names.length === most) return false
        names.push({ name, cookie: next })
        return true
      })
      return result === 0 ? names : result
    })
  }
  /** The answer is what a program hears. The page looks once more, for what only it hears, and both have to say the same. */
  stat(path: string, into: Stat): number {
    const told = this.made("stat", () => this.files.stat(path, false, into))
    if (told !== 0) return told
    const found = this.made<Facts | number>("look", () => this.files.look(path))
    // The page also reads where a link leads, and that can be on the disk.
    if (typeof found === "number" && into.type === FileType.LINK) return found
    const differences = this.watch.made("stat", () => completed(into, found, this.rows))
    this.watch.tellsOneThing(path, differences)
    return 0
  }
  readlink(path: string): string | number {
    return this.made("readlink", () => this.files.readlink(path))
  }
  chmod(path: string, mode: number): number {
    return this.made("chmod", () => this.files.chmod(path, mode, AS_ITSELF))
  }
  mkdir(path: string, mode: number): number {
    return this.made("mkdir", () => this.files.mkdir(path, mode, AS_ITSELF))
  }
  rmdir(path: string): number {
    return this.made("rmdir", () => this.files.rmdir(path, AS_ITSELF))
  }
  unlink(path: string): number {
    return this.made("unlink", () => this.files.unlink(path, AS_ITSELF))
  }
  rename(from: string, to: string): number {
    return this.made("rename", () => this.files.rename(from, to, AS_ITSELF))
  }
  link(from: string, to: string): number {
    return this.made("link", () => this.files.link(from, to, AS_ITSELF))
  }
  symlink(target: string, path: string): number {
    return this.made("symlink", () => this.files.symlink(target, path, AS_ITSELF))
  }

  // ---- What keeps a file in memory, and what hides a directory ----

  /** The number of the watch, or -errno. */
  beginToWatch(path: string, mask: number): number {
    return this.made("watch", () => {
      const opened = this.watches.open()
      return opened < 0 ? -Math.abs(opened) : this.watches.add(path, mask)
    })
  }
  stopWatching(number: number): number {
    return this.made("unwatch", () => this.watches.remove(number))
  }
  /** Hides a directory behind a new volume in memory. */
  mount(path: string, mode: number, pages: number): number {
    return this.made("mount", () => this.lists.now({ kind: Making.MOUNT, path, mode, pages }))
  }
  /** Takes it away with all that is in it. */
  unmount(path: string): number {
    const errno = this.made("unmount", () =>
      this.page.needing(AS_ITSELF, (core) => core.tryUnmount(path)),
    )
    if (errno === 0) this.page.needed.sweep()
    return errno
  }
}

/** All tables of a kernel are there, and the one process that makes the calls. `check` hears what is wrong with a call. */
export const coreInRust =
  (core: BuiltCore, check: Check): ProgramCore =>
  (pages) =>
    rustTables(core, check, joinedLayout(pages))

export function rustTables({ modules, ...built }: BuiltCore, check: Check, at: KernelLayout) {
  const core = newTables(at, AREAS)
  const tables = { memory: core.tables.buffer as unknown as SharedArrayBuffer, at }
  const all = { ...modules, ...core }
  return {
    ...tables,
    diskParts: (onUnlocked) => {
      return diskStart({ ...tables, core: all }, (_, kernel) => () => {
        onlyWaits(kernel)
        const disk = new DiskCore(new PausingCore(all, kernel, built.planted, onUnlocked))
        return { make: inRust(disk), answered: () => disk.answered() }
      }).begin()
    },
    callsWith: (disk: Answering, owner: number = PAGE_OWNER) =>
      new CallsInRust(tables, all, built, disk, check, owner),
  } satisfies CoreTables
}
