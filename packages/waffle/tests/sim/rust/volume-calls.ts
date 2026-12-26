/**
 * The kernel's core in Rust under the programs of a volume. They call as the page does, through `PageCore`: such a call never
 * sleeps, and is made again from its start when the disk Worker has answered. That Worker is in the same thread here, so nobody
 * could sleep until it does.
 */
import { BLOCK } from "../../../kernel/abi/calls.ts"
import { type CoreModules, RustCore } from "../../../kernel/core/core.ts"
import { FilesInRust } from "../../../kernel/core/files-in-rust.ts"
import { type Beside, PageCore } from "../../../kernel/core/page.ts"
import { answerOf } from "../../../kernel/core/reply.ts"
import { ActsAs, Answer, Step } from "../../../kernel/core/shared-numbers.ts"
import { addressesOf, newTables, type Tables as CoreMemory } from "../../../kernel/core/tables.ts"
import {
  DISK_OWNER,
  Files,
  FIRST_PROCESS_LOAD,
  Head,
  Kernel,
  LoadField,
  LoadState,
  Locks,
  P,
  PAGE_OWNER,
  PROC_BASE,
  StoreErrno as Errno,
  type StoreStat as Stat,
} from "../../kernel/core.ts"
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

/** The compiled core, and the number of the planted fault that counts in it, or 0. */
export interface BuiltCore {
  readonly modules: Omit<CoreModules, keyof CoreMemory>
  readonly planted: number
}

/** Only the page makes calls here, and it has an area of its own. */
const NO_WORKERS = { workers: 0 } as const
/** The page acts as root everywhere. */
const AS_ITSELF: Beside = { acts: ActsAs.Itself }
/** A call that asks the disk Worker more often than this will never have all that it needs. */
const ASKS_MOST = 10_000
/** How many bits of a `LongAnswer` in `crates/kernel/abi` a ticket has. */
const TICKET_BITS = 32

/** In the system TypeScript would make the call then, and nobody would notice. A suite that passes has looked at Rust. */
function leave(name: string): never {
  throw new Error(`the core in Rust left ${name} to TypeScript`)
}

/** What the module offers to whoever is around it, and to no program. */
interface Saves {
  save_all(caller: number): bigint
  saved(caller: number, ticket: number): bigint
}
type Truncate = (caller: number, fd: number, size: bigint, how: number) => bigint

/** Emptying a long file takes several steps, and whoever does it can be ended between two of them. */
class SteppedCore extends RustCore {
  declare readonly kernel: WebAssembly.Exports
  endsAfterStep = false
  constructor(modules: CoreModules, kernel: Kernel, planted: number) {
    super(modules, kernel, { at: { ...addressesOf(modules, kernel.at, kernel.worker), planted } })
    const cut = this.kernel.truncate as unknown as Truncate
    const truncate: Truncate = (caller, fd, size, how) => {
      if (this.endsAfterStep && (how & Step.LATER) !== 0) throw new Ended()
      return cut(caller, fd, size, how)
    }
    this.kernel = { ...this.kernel, truncate }
  }
}
/** Rust leaves one call to TypeScript: the last `close` of a file that goes then, because it has no name, or none in memory. */
class PageAlone extends PageCore {
  private readonly rows: FileRows
  constructor(
    private readonly tables: Tables,
    private readonly beside: Kernel,
    modules: CoreModules,
    makeCore: () => RustCore,
  ) {
    const fail = (error: unknown): never => {
      throw error
    }
    super(beside, modules, fail, makeCore)
    this.rows = new FileRows(tables)
  }
  override closeInTypeScript(slot: number, fd: number): number {
    if (!this.rows.isLeaving(this.handleOf(slot, fd))) return leave("close")
    const { memory, at } = this.tables
    this.beside.handles ??= new Files(memory, at, PAGE_OWNER + 1)
    return super.closeInTypeScript(slot, fd)
  }
}

class CallsInRust implements Calls {
  readonly late = undefined
  readonly renewsEmpty = true
  /** A call waits for a page or a name. The question is in the tables. */
  isWaiting = false
  /** That call is being made again. What the disk has answered is for it alone. */
  private isGoingOn = false
  private readonly kernel: Kernel
  private readonly core: SteppedCore
  private readonly page: PageCore
  private readonly files: FilesInRust
  private readonly rows: FileRows
  /** The process that makes the calls. */
  private readonly slot: number
  private readonly words: Int32Array
  /** Where that one asks the disk Worker. */
  private readonly asked: number
  private readonly opened = new Set<number>()

  constructor(
    private readonly tables: Tables,
    modules: CoreModules,
    planted: number,
    private readonly disk: Answering,
  ) {
    const { memory, at } = tables
    const kernel = new Kernel(memory, at, PAGE_OWNER)
    kernel.locks = new Locks(kernel)
    // Nobody can have the lock while a call is made, or it would never be free.
    kernel.mutex.mayPark = false
    this.kernel = kernel
    this.core = new SteppedCore(modules, kernel, planted)
    this.slot = kernel.createHost(PAGE_OWNER)
    kernel.words[PROC_BASE + this.slot * P.WORDS + P.Umask] = 0
    this.page = new PageAlone(tables, kernel, modules, () => this.core)
    this.files = new FilesInRust(this.page, this.slot)
    this.rows = new FileRows(tables)
    this.words = new Int32Array(memory, at.base * Int32Array.BYTES_PER_ELEMENT)
    const row = Head.LOADS + (FIRST_PROCESS_LOAD + this.slot) * LoadField.WORDS
    this.asked = row + LoadField.STATE
  }
  get endsAfterStep(): boolean {
    return this.core.endsAfterStep
  }
  set endsAfterStep(isEnded: boolean) {
    this.core.endsAfterStep = isEnded
  }

  // ---- Waiting for the disk Worker ----

  /** Makes a call until the disk Worker has brought all that it needs. */
  private made<T>(name: string, call: () => T | undefined): T | number {
    for (let asks = 0; asks < ASKS_MOST; asks++) {
      const answer = call()
      if (answer === undefined) return leave(name)
      if (answer !== BLOCK) {
        this.over()
        return answer
      }
      if (!this.bring()) return -Errno.AGAIN
    }
    throw new Error(`${name} asks the disk Worker without end`)
  }
  private get isAsked(): boolean {
    return Atomics.load(this.words, this.asked) === LoadState.ASKED
  }
  /** What the last call needs. False when that comes later. */
  private bring(): boolean {
    if (!this.isAsked) return this.makeRoom()
    // There is one place to ask in, and another program waits there.
    if (this.isWaiting) return false
    this.isWaiting = !this.disk.serve()
    return !this.isWaiting
  }
  /** The call has asked for a save. When nobody can make one now, it fails, as in the other core. */
  private makeRoom(): boolean {
    if (this.disk.save() !== undefined) return true
    this.over()
    return false
  }
  /** What the disk Worker has answered is of no use to the next call. */
  private over(): void {
    if (!this.isWaiting && !this.isGoingOn) this.page.over()
  }
  private onDisk: Kernel | undefined
  answered(goOn: () => void): void {
    const { memory, at } = this.tables
    this.onDisk ??= new Kernel(memory, at, DISK_OWNER)
    this.onDisk.wakeDiskWaiters()
    if (!this.isWaiting || this.isAsked) return
    this.isWaiting = false
    this.isGoingOn = true
    goOn()
    this.isGoingOn = false
    this.over()
  }

  save(): Save {
    const answer = this.ask("save_all", (saves, caller) => saves.save_all(caller))
    const ticket = Number(BigInt.asIntN(TICKET_BITS, answer))
    if (answer > 0n) return { ticket, result: 0 }
    return { ticket: undefined, result: this.errnoOf("save_all", Number(answer)) }
  }
  saved(ticket: number): number {
    const reply = this.ask("saved", (saves, caller) => saves.saved(caller, ticket))
    return this.errnoOf("saved", answerOf(reply))
  }
  private ask(name: string, call: (saves: Saves, caller: number) => bigint): bigint {
    const answer = this.page.ask((core) =>
      core.whole(() => call(core.kernel as unknown as Saves, core.caller(this.slot))),
    )
    return answer ?? leave(name)
  }
  /** 0 or -errno. Below those are the numbers of `Answer`, and none of them may come here. */
  private errnoOf(name: string, answer: number): number {
    if (answer <= 0 && answer > Answer.NOT_YET) return answer
    throw new Error(`the core in Rust answers ${answer} to ${name}`)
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
      this.made(
        "close",
        () =>
          page.make(slot, ({ wasi_snapshot_preview1: wasi }) => wasi.fd_close(fd)) ??
          page.closeInTypeScript(slot, fd),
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
  names(handle: number): string[] | number {
    return this.made<string[] | number>("readdir", () => {
      const names: string[] = []
      const result = this.files.readdir(handle, (name) => void names.push(name))
      return result === 0 ? names : result
    })
  }
  stat(path: string, into: Stat): number {
    const result = this.made("stat", () => this.files.stat(path, false, into))
    if (result === 0) this.rows.complete(into)
    return result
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
}

/** All tables of a kernel are there, and the one process that makes the calls. */
export const coreInRust =
  ({ modules, planted }: BuiltCore): ProgramCore =>
  (pages): CoreTables => {
    const at = joinedLayout(pages)
    const core = newTables(at, NO_WORKERS)
    const tables = { memory: core.tables.buffer as unknown as SharedArrayBuffer, at }
    const all = { ...modules, ...core }
    return { ...tables, callsWith: (disk) => new CallsInRust(tables, all, planted, disk) }
  }
