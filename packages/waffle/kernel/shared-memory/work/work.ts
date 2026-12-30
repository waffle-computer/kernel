/** The part of `mmap`, `mprotect`, `mremap`, `munmap` and `msync` that touches bytes. The bridge
 * has claimed the mappings in the kernel before, and settles or takes back the change after it. */
import { EAGAIN, EINVAL } from "../../../core/control/errno.ts"
import type { BlockingImport, Placement, Seat } from "../../abi/placement.ts"
import type { Task } from "../../core.ts"
import { isOutOfStack } from "../../core/host-calls.ts"
import { MAX_MEMORY_OBJECTS } from "../../core/regions.ts"
import { Answer } from "../../core/shared-numbers.ts"
import { Busy, MapFlag, MappingCalls, PartState, Work } from "../calls.ts"
import type { HeldPart } from "../exchange/exchange.ts"
import { futexWord } from "../home.ts"
import type { MappedThread, Steps, WorkHost } from "./contract.ts"
import { PartPages } from "./pages.ts"
import { busyAt, locked, stepsImport } from "./waiting.ts"

const WRITE = 2
const FREE = 0
const FROM_THE_FIRST = 0
/** Something has changed since the caller looked. */
const LOOK_AGAIN = -EAGAIN

/** A mapping that this call has claimed. Its part and addresses stay until the call is over. */
interface Claimed {
  readonly id: number
  /** The one before it in the memory's list. Only in front of the first one that can be another by now. */
  readonly before: number
  readonly part: number
}
type Held = number | { readonly holder: number }

const heldBuffer = (buffer: SharedArrayBuffer, brings: bigint): HeldPart => ({
  buffer,
  brings,
  raise: () => {
    throw new Error("Filling a copy changes no file")
  },
})

/** Runs an operation, and answers whether it had to wait. */
function* waited(operation: Steps<void>): Steps<boolean> {
  let hasWaited = false
  for (let step = operation.next(); !step.done; step = operation.next()) {
    hasWaited = true
    yield step.value
  }
  return hasWaited
}

class MappingWork {
  private readonly calls: MappingCalls
  private readonly pages: PartPages

  constructor(private readonly host: WorkHost) {
    this.calls = new MappingCalls(host.core)
    this.pages = new PartPages(host, this.calls)
  }

  *run(caller: number, work: number, first: number, bytes: number, prot: number): Steps<number> {
    switch (work) {
      case Work.Prepare:
        return yield* this.prepare(caller, first, bytes, (prot & WRITE) !== 0)
      case Work.Exchange:
        return yield* this.publishLast()
      case Work.Sync:
        return yield* this.sync(caller, first, bytes)
      case Work.Wait:
        return yield* this.untilFree(first)
      case Work.Sweep:
        return this.sweep()
      default:
        return EINVAL
    }
  }

  /** Whatever can fail comes first, for all parts. Nobody sees a copy change before that. */
  private *prepare(caller: number, first: number, bytes: number, writes: boolean): Steps<number> {
    const thread = yield* this.host.thread()
    if (typeof thread === "number") return thread
    const claimed = this.claimed(caller, first, bytes)
    if (typeof claimed === "number") return claimed
    for (const { part } of claimed) {
      const errno = yield* this.pages.ready(caller, part, writes)
      if (errno !== 0) return errno
    }
    for (const map of claimed) {
      const errno = yield* this.fill(thread, caller, map, writes)
      if (errno !== 0) return errno
      yield { turn: true }
    }
    return 0
  }

  private *fill(
    thread: MappedThread,
    caller: number,
    map: Claimed,
    writes: boolean,
  ): Steps<number> {
    const { part } = map
    for (;;) {
      const buffer = yield* this.pages.full(caller, part)
      if (typeof buffer === "number") return buffer
      const result = this.holding(caller, part, () =>
        this.copyIn(thread, caller, map, buffer, writes),
      )
      if (typeof result !== "number") yield { part, holder: result.holder }
      else if (result === Answer.BUSY) this.host.core.around.awaitLock()
      else if (result !== LOOK_AGAIN) return Math.abs(result)
    }
  }

  /** With Busy, unless somebody else has it. Trying the stack first keeps a program from breaking
   * off what follows. A fill that breaks off all the same has torn the memory and let go of Busy
   * already. The release here changes nothing then, because this Worker is not the holder. */
  private holding(caller: number, part: number, work: () => number): Held {
    this.host.tryStack()
    const { calls } = this
    const holder = calls.call("mapping_busy", caller, part, Busy.Take)
    if (holder > 0) return { holder }
    if (holder < 0) return holder
    let released: number = Answer.NOT_HERE
    let result: number
    try {
      result = work()
    } finally {
      released = calls.call("mapping_busy", caller, part, Busy.Release)
    }
    if (released !== Answer.DONE) throw new Error("Could not release the shared file buffer")
    return result
  }

  private copyIn(
    thread: MappedThread,
    caller: number,
    map: Claimed,
    buffer: SharedArrayBuffer,
    writes: boolean,
  ): number {
    const { calls, host } = this
    if (host.buffers.get(map.part) !== buffer) return LOOK_AGAIN
    const state = locked(host.core, () => calls.call("mapping_part", caller, map.part))
    if (state !== PartState.Full) return state < 0 ? state : LOOK_AGAIN
    const id = this.find(caller, map)
    if (id < 0) return id
    const { part, copy, twin, bytes, flags, brings } = calls.map()
    if (part !== map.part) return LOOK_AGAIN
    const isEnough = !writes || (flags & MapFlag.Write) !== 0
    if ((flags & MapFlag.Filled) !== 0 && isEnough) return Answer.DONE
    thread.fill({ copy, twin, bytes }, heldBuffer(buffer, brings))
    return locked(host.core, () => calls.call("mapping_fill", caller, id))
  }

  /** The mappings of the allocation, in the order of their addresses. Or an errno. */
  private claimed(caller: number, first: number, bytes: number): readonly Claimed[] | number {
    const found: Claimed[] = []
    let left = bytes
    let before = FROM_THE_FIRST
    let id = this.find(caller, { id: first, before })
    for (;;) {
      if (id < 0) return -id
      const map = this.calls.map()
      if (id === 0 || map.bytes > left) throw new Error("A mapping has lost some of its parts")
      found.push({ id, before, part: map.part })
      left -= map.bytes
      if (left === 0) return found
      before = id
      id = this.behind(caller, before)
    }
  }

  private behind(caller: number, before: number): number {
    return locked(this.host.core, () => this.calls.call("mapping_copy", caller, before))
  }

  /** Finds a claimed mapping, and leaves its row on the stage. Or a negative errno. */
  private find(caller: number, { id, before }: Pick<Claimed, "id" | "before">): number {
    let next = this.behind(caller, before)
    while (next !== id) {
      if (next === 0) throw new Error("A claimed mapping has gone")
      if (next < 0 && next !== LOOK_AGAIN) return next
      // A sibling has unmapped the one where this stood.
      next = this.behind(caller, next < 0 ? FROM_THE_FIRST : next)
    }
    return id
  }

  private *publish(): Steps<number> {
    const thread = yield* this.host.thread()
    if (typeof thread === "number") return thread
    yield* thread.before()
    return 0
  }

  /** The program loses the mapping or its right to write there next, and siblings store on during a
   * wait. So this ends with an exchange that has not waited. */
  private *publishLast(): Steps<number> {
    const thread = yield* this.host.thread()
    if (typeof thread === "number") return thread
    let hasWaited = true
    while (hasWaited) hasWaited = yield* waited(thread.before())
    return 0
  }

  private *sync(caller: number, first: number, bytes: number): Steps<number> {
    const published = yield* this.publish()
    if (published !== 0) return published
    const claimed = this.claimed(caller, first, bytes)
    if (typeof claimed === "number") return claimed
    for (const { part } of claimed) {
      const buffer = yield* this.pages.full(caller, part)
      if (typeof buffer === "number") return buffer
      const errno = yield* this.host.storage.save(caller, part)
      if (errno !== 0) return errno
    }
    return 0
  }

  /** Until whoever has Busy now has let go. The bridge looks again whether it can settle the change. */
  private *untilFree(part: number): Steps<number> {
    if (part < 1 || part > MAX_MEMORY_OBJECTS) return EINVAL
    const { words } = this.host.kernel
    const holder = Atomics.load(words, busyAt(part))
    if (holder === FREE) return 0
    while (Atomics.load(words, busyAt(part)) === holder) yield { part, holder }
    return 0
  }

  /** The change is already made, so the call must not fail for want of a stack. */
  private sweep(): number {
    const { storage } = this.host
    try {
      this.host.tryStack()
      storage.sweep()
    } catch (error) {
      if (!isOutOfStack(error)) throw error
      queueMicrotask(() => storage.sweep())
    }
    return 0
  }
}

export type WorkImports = Readonly<
  Record<"mapping_work" | "mapping_futex", WebAssembly.ImportValue>
>

/** For the bridge beside one program. Nothing is loaded before the program maps something. */
export function mappingWork(
  seat: Seat<Task>,
  placement: Pick<Placement<Task>, "blocking" | "renew">,
  host: WorkHost,
): WorkImports {
  const work = new MappingWork(host)
  // JavaScript gets an i32 as a signed number, so 2 GiB and more would be negative.
  const steps = stepsImport(seat, placement, host, (caller, kind, first, bytes, prot) =>
    work.run(caller, kind, first, bytes >>> 0, prot),
  )
  const spec: BlockingImport = {
    ...steps,
    // The bridge ends the change right after an exchange, and siblings could store in between.
    keepsTurn: true,
  }
  return {
    mapping_work: placement.blocking(seat, spec),
    // The kernel has counted the thread among those that wait, and that holds the part.
    mapping_futex: ((_caller: number, part: number, offset: number, bytes: number): bigint => {
      const buffer = host.buffers.get(part)
      if (!buffer) throw new Error("A waiter without the buffer of its part")
      return futexWord(buffer, offset, bytes)
    }) as WebAssembly.ImportValue,
  }
}
