/**
 * The page's way into the core in Rust. The page calls as a program does: for a process of its own, and through the module that
 * is beside every program. So whatever a program can call, the page can call too, and nothing is written twice for it.
 *
 * In the place of a program's memory it has some room behind the tables. A memory of its own would take one of the eight fast
 * places that WebKit has for them, and the programs need those.
 *
 * And it may not sleep. A call that would have to is over at once, and the page makes it again later. When the call has done a
 * part by then, it answers that part instead, as a `write` does on Linux when a signal comes.
 */
import { ofShared, ofWall } from "../../store/clock.ts"
import { BLOCK } from "../abi/calls.ts"
import { ENDLESS } from "../abi/placement.ts"
import { Errno } from "../core-ts/combined/kernel/layout.ts"
import { AREA, ROOM } from "./area.ts"
import { type Imports, offeredBy, type RustCore } from "./core.ts"
import { Answer } from "./shared-numbers.ts"
import { roomOf } from "./tables.ts"
import type { Waits } from "./waits.ts"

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
  }
}
/** What is behind a call that is not in Rust, or not for this case. */
const notHere = (() => Answer.NOT_HERE) as WebAssembly.ImportValue
/** The call would have to wait. */
class WouldWait extends Error {}
const never = ((): never => {
  throw new Error("no call of the page comes here")
}) as WebAssembly.ImportValue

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
  private readonly calls: PageCalls
  private readonly enter: (slot: number) => void
  private slot = 0
  /** What a `read` or `write` has moved before it came to a part that is for TypeScript. */
  private moved = 0
  /** Processes with a call that would have waited and is not over. */
  private readonly waiting = new Set<number>()

  constructor(private readonly core: RustCore) {
    const { modules, around } = core
    this.bytes = new Uint8Array(modules.tables.buffer)
    this.view = new DataView(modules.tables.buffer)
    const room = roomOf(around.at)
    this.answer = room + ROOM.ANSWER
    this.path = room + ROOM.PATH
    this.otherPath = room + ROOM.OTHER_PATH
    this.data = room + ROOM.DATA
    const imports: Imports = {}
    for (const { module, name } of offeredBy(modules.bridge))
      (imports[module] ??= {})[name] = notHere
    const budget = new WebAssembly.Global({ value: "i32", mutable: true }, ENDLESS)
    const beside = core.beside(modules.tables, imports, budget, this.waits())
    this.calls = imports as unknown as PageCalls
    this.enter = (slot) => {
      this.slot = slot
      budget.value = ENDLESS
      beside.enter(slot)
    }
  }
  private waits(): Waits {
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
      wait_for_lock: (() => this.core.around.awaitLock()) as WebAssembly.ImportValue,
      broken_pipe: (() => Errno.PIPE) as WebAssembly.ImportValue,
      // Only a process with threads keeps a file.
      let_go: never,
      // `enter` gives each call more than it can use up.
      pause: never,
      progress: ((bytes: number) => void (this.moved = bytes)) as WebAssembly.ImportValue,
    }
  }

  /**
   * Makes a call of a program for process `slot` of the page, and answers what that returns. `BLOCK` when it would have to wait,
   * and `undefined` when TypeScript has to make it. It throws `LockTaken` when somebody else has the lock. The call has done
   * nothing then. So it belongs into `Files.patient` or `SharedLock.again`, and never under the lock.
   */
  make(slot: number, call: (calls: PageCalls) => number): number | undefined {
    this.enter(slot)
    try {
      const result = call(this.calls)
      // What the disk has answered to this call is not for the next one.
      if (this.waiting.delete(slot)) this.core.fileOver(slot)
      return result === Answer.NOT_HERE ? this.elsewhere() : result
    } catch (error) {
      if (error instanceof WouldWait) return BLOCK
      throw error
    }
  }
  private elsewhere(): number | undefined {
    const { moved } = this
    if (moved === 0) return undefined
    this.moved = 0
    this.view.setUint32(this.answer, moved, true)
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
