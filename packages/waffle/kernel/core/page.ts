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
 * While the page itself has the lock, it is TypeScript that makes every call. Rust would find the lock taken, and give it away to
 * take it anew. Then somebody else could come between what the page has seen and what it does about that.
 */
import { ofShared, ofWall } from "../../store/clock.ts"
import { BLOCK } from "../abi/calls.ts"
import { ENDLESS } from "../abi/placement.ts"
import type { Kernel } from "../core-ts/combined/kernel/kernel.ts"
import { Errno } from "../core-ts/combined/kernel/layout.ts"
import { AREA, ROOM } from "./area.ts"
import { type CoreModules, type Imports, offeredBy, RustCore } from "./core.ts"
import { Answer } from "./shared-numbers.ts"
import { roomOf } from "./tables.ts"
import type { Waits } from "./waits.ts"

/** In the place of a process: the page itself, as root. That process is made with the first call that asks for it. */
export const PAGE_ITSELF = -1
/** The directory for a path that starts at the root anyway. */
export const FROM_ROOT = -2
/** What a `read` or `write` of the page can move, because `data` has no more room. */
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
  }
  readonly runtime_net: {
    socket(domain: number, type: number, protocol: number, out: number): number
    bind(fd: number, address: number, bytes: number): number
    listen(fd: number, most: number): number
    accept4(fd: number, address: number, bytes: number, flags: number, out: number): number
    setsockopt(fd: number, level: number, name: number, value: number, bytes: number): number
    shutdown(fd: number, how: number): number
    send(fd: number, from: number, bytes: number, flags: number, out: number): number
    recv(fd: number, into: number, most: number, flags: number, out: number): number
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
    fd_close(fd: number): number
    fd_read(fd: number, pieces: number, count: number, out: number): number
    fd_write(fd: number, pieces: number, count: number, out: number): number
  }
}
/** What is behind a call that is not in Rust, or not for this case. */
const notHere = (() => Answer.NOT_HERE) as WebAssembly.ImportValue
/** The call would have to wait. */
class WouldWait extends Error {}
const never = ((): never => {
  throw new Error("no call of the page comes here")
}) as WebAssembly.ImportValue

/** What comes with the first call. */
interface Instance {
  readonly core: RustCore
  readonly calls: PageCalls
  enter(slot: number): void
}
/** After a start that failed there is no other one for so long, and after each more that fails for twice as long, up to a minute. */
const FIRST_PAUSE_MS = 1000
const LONGEST_PAUSE_MS = 60_000

/** The system makes one and keeps it, for every part of the page that has calls in Rust. */
export class PageCore {
  /** All of the memory with the tables. What a call takes and answers is at the addresses below, and nothing else is the page's here. */
  readonly bytes: Uint8Array
  readonly view: DataView
  /** Where every call puts what it answers. A `read` or `write` has its count here. */
  readonly answer: number
  readonly path: number
  /** For a call with two paths. */
  readonly otherPath: number
  readonly data: number
  private instance: Instance | undefined
  /** The process of `PAGE_ITSELF`. */
  private itself: number | undefined
  private notBefore = 0
  private pauseMs = FIRST_PAUSE_MS
  /** Whose call it is now. */
  private slot = 0
  /** What a `read` or `write` has moved before it came to a part that is for TypeScript. */
  private moved = 0
  /** Processes with a call that would have waited and is not over. */
  private readonly waiting = new Set<number>()

  /** `onError` hears why there is no instance. The calls go to TypeScript then. `now` is the clock of the pauses. */
  constructor(
    private readonly kernel: Kernel,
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
  }
  private begin(): Instance {
    const { modules } = this
    const core = this.makeCore()
    const imports: Imports = {}
    for (const { module, name } of offeredBy(modules.bridge))
      (imports[module] ??= {})[name] = notHere
    const budget = new WebAssembly.Global({ value: "i32", mutable: true }, ENDLESS)
    const beside = core.beside(modules.tables, imports, budget, this.waits(core))
    const enter = (slot: number): void => {
      budget.value = ENDLESS
      beside.enter(slot)
    }
    return { core, calls: imports as unknown as PageCalls, enter }
  }
  private start(): Instance | undefined {
    if (this.now() < this.notBefore) return undefined
    try {
      this.instance = this.begin()
    } catch (error) {
      this.pause()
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
    const { kernel } = this
    const slot = kernel.createHost(kernel.worker)
    if (slot >= 0) this.itself = slot
    else this.pause()
    return this.itself
  }
  private waits(core: RustCore): Waits {
    const wait = ((): never => {
      this.waiting.add(this.slot)
      throw new WouldWait("the page may not wait")
    }) as WebAssembly.ImportValue
    return {
      wait,
      wait_once: wait,
      wait_on: wait,
      may_sleep: (() => 0) as WebAssembly.ImportValue,
      // It has no signal handlers.
      called: (() => 0) as WebAssembly.ImportValue,
      now: (() => performance.now()) as WebAssembly.ImportValue,
      of_shared: ofShared as WebAssembly.ImportValue,
      of_wall: ofWall as WebAssembly.ImportValue,
      wait_for_lock: (() => core.around.awaitLock()) as WebAssembly.ImportValue,
      broken_pipe: (() => Errno.PIPE) as WebAssembly.ImportValue,
      // Only a process with threads keeps a file.
      let_go: never,
      // `enter` gives each call more than it can use up.
      pause: never,
      progress: ((bytes: number) => void (this.moved = bytes)) as WebAssembly.ImportValue,
    }
  }

  /**
   * Makes a call of a program for process `slot` of the page, or for `PAGE_ITSELF`, and answers what that returns. `BLOCK` when it
   * would have to wait, and `undefined` when TypeScript has to make it. It throws `LockTaken` when somebody else has the lock. The
   * call has done nothing then. So it belongs into `Files.patient` or `SharedLock.again`.
   */
  make(slot: number, call: (calls: PageCalls) => number): number | undefined {
    const instance = this.current()
    if (!instance) return undefined
    const process = slot === PAGE_ITSELF ? this.ownProcess() : slot
    return process === undefined ? undefined : this.run(instance, process, call)
  }
  /**
   * The same for what the module offers to whoever is around it, and to no program: `call` says itself for whom. It may wait for
   * nothing but the lock.
   */
  ask<T>(call: (core: RustCore) => T | undefined): T | undefined {
    const { ready } = this
    return ready && call(ready)
  }
  /** For the page's `Kernel`, whose calls ask for it each time. */
  get ready(): RustCore | undefined {
    return this.current()?.core
  }
  private current(): Instance | undefined {
    if (this.kernel.mutex.held()) return undefined
    return this.instance ?? this.start()
  }
  private run(
    { core, calls, enter }: Instance,
    slot: number,
    call: (calls: PageCalls) => number,
  ): number | undefined {
    this.slot = slot
    this.moved = 0
    enter(slot)
    try {
      const result = call(calls)
      // What the disk has answered to this call is not for the next one.
      if (this.waiting.delete(slot)) core.fileOver(slot)
      return result === Answer.NOT_HERE ? this.elsewhere() : result
    } catch (error) {
      if (error instanceof WouldWait) return BLOCK
      throw error
    }
  }
  private elsewhere(): number | undefined {
    if (this.moved === 0) return undefined
    this.view.setUint32(this.answer, this.moved, true)
    return 0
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
