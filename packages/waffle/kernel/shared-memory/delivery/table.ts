import { Answer, type RustCore } from "../../core.ts"
import {
  MAX_MEMORY_OBJECTS,
  MEMORY_OBJECT_BASE,
  MemoryObjectKind,
  MemoryPart,
} from "../../tables/regions.ts"
import { Errno } from "../../tables/layout.ts"
import { LockTaken } from "../../tables/lock.ts"
import { type BufferAction, MappingCalls, PartState } from "../calls.ts"
import { RECHECK_MS } from "./mail.ts"

const UNUSED_OWNER = 0
const WORD_BITS = Uint32Array.BYTES_PER_ELEMENT * 8
const FIRST_BIT = 1
/** Part numbers begin with this one. */
const FIRST_PART = 1

export const pause = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, RECHECK_MS))

type Snapshot = ReturnType<MappingCalls["part"]>

export function known(snapshot: Snapshot, owner: number): boolean {
  const word = Math.floor(owner / WORD_BITS)
  const bits = [snapshot.low, snapshot.high, snapshot.disk][word]!
  return (bits & (FIRST_BIT << (owner % WORD_BITS))) !== 0
}

/**
 * Whether a buffer is on its way to `owner`, or is to be dropped by it. The page marks the row before it posts, and only the owner's own
 * drop takes the mark away after that. Read without the lock: whoever changes a row for the owner wakes it afterwards.
 */
export function owes(words: Int32Array, owner: number, has: (part: number) => boolean): boolean {
  const word = MemoryPart.Known + Math.floor(owner / WORD_BITS)
  const bit = FIRST_BIT << (owner % WORD_BITS)
  for (let index = 0; index < MAX_MEMORY_OBJECTS; index++) {
    const row = MEMORY_OBJECT_BASE + index * MemoryPart.WORDS
    if (Atomics.load(words, row + MemoryPart.Kind) !== MemoryObjectKind.Part) continue
    if ((Atomics.load(words, row + word) & bit) === 0) continue
    const isLeaving = Atomics.load(words, row + MemoryPart.State) === PartState.Leaving
    if (isLeaving || !has(index + FIRST_PART)) return true
  }
  return false
}

/** A page can lose its instance between calls. Capture the stage or post to the
 * current Worker in the same turn as the successful Rust call. */
export class PageTable {
  constructor(private page: { readonly ready: RustCore | undefined } | undefined) {}

  get closed(): boolean {
    return this.page === undefined
  }

  stop(): void {
    this.page = undefined
  }

  async read(part: number): Promise<{ state: number; row?: Snapshot }> {
    let row: Snapshot | undefined
    const state = await this.step((calls, caller) => {
      const answer = calls.call("mapping_part", caller, part)
      if (answer > 0) row = calls.part()
      return answer
    })
    return row ? { state, row } : { state }
  }

  change(part: number, action: BufferAction, owner = UNUSED_OWNER): Promise<number> {
    return this.step((calls, caller) => calls.call("mapping_buffer", caller, part, action, owner))
  }

  /** The page's mutex never parks. It can repair a previous interrupted
   * change or throw LockTaken when another Worker still has the lock. */
  private tryRepair(core: RustCore): void {
    try {
      core.around.awaitLock()
    } catch (error) {
      if (!(error instanceof LockTaken)) throw error
    }
  }

  async step(tryOnce: (calls: MappingCalls, caller: number) => number): Promise<number> {
    while (this.page) {
      const core = this.page.ready
      if (core) {
        const result = tryOnce(new MappingCalls(core), core.caller(0))
        if (result !== Answer.BUSY) return result
        this.tryRepair(core)
      }
      await pause()
    }
    return -Errno.IO
  }
}
