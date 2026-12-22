/** Lend memories to programs, so that a shell loop does not leave one behind per command. From `lab/home`. */
import type { MemoryShape } from "./prepare.ts"
import { PAGE } from "./program.ts"

/** How far a memory may have grown and still be lent again, unless the kernel is told otherwise. */
const SPARE_PAGES = 32
/** What a Worker keeps for the next programs: a few small memories and one or two of a shell. */
const KEPT_PAGES = 200

export class MemoryPool {
  private readonly spare = new Map<string, WebAssembly.Memory[]>()
  private keptPages = 0
  /** Memories let go since the last collection that this Worker asked for. */
  private dead = 0
  made = 0
  lent = 0
  clearedBytes = 0
  constructor(private readonly sparePages = SPARE_PAGES) {}
  private listOf({ initial, maximum }: MemoryShape): WebAssembly.Memory[] {
    const key = `${initial}:${maximum}`
    let list = this.spare.get(key)
    if (!list) this.spare.set(key, (list = []))
    return list
  }
  /** Throws a `RangeError` when the engine has no room. */
  take(shape: MemoryShape): WebAssembly.Memory {
    const memory = this.listOf(shape).pop()
    if (memory) {
      this.lent++
      this.keptPages -= memory.buffer.byteLength / PAGE
      return memory
    }
    const made = new WebAssembly.Memory(shape.maximum === undefined ? { initial: shape.initial } : { initial: shape.initial, maximum: shape.maximum })
    this.made++
    return made
  }
  /**
   * Memory cannot shrink. One that has grown a little is lent again as it is, because a program counts its size itself.
   * One that has grown a lot goes to the garbage collector.
   */
  give(memory: WebAssembly.Memory, shape: MemoryShape): void {
    const { buffer } = memory
    const pages = buffer.byteLength / PAGE
    if (pages > shape.initial + this.sparePages || this.keptPages + pages > KEPT_PAGES) {
      this.dead++
      return
    }
    new Uint8Array(buffer).fill(0)
    this.clearedBytes += buffer.byteLength
    this.keptPages += pages
    this.listOf(shape).push(memory)
  }
  /** Another Worker cannot get a memory. No engine has a call to collect, but V8 does it when a new one is asked for in vain. */
  makeRoom(): void {
    for (const list of this.spare.values()) this.dead += list.splice(0).length
    this.keptPages = 0
    if (this.dead === 0) return
    this.dead = 0
    try {
      new WebAssembly.Memory({ initial: 1, maximum: 1 })
      this.dead = 1
    } catch {
      // Collected, and still no room.
    }
  }
}
