import { EAGAIN } from "../../../core/control/errno.ts"
import { BLOCK } from "../../abi/calls.ts"
import { Answer } from "../../core/shared-numbers.ts"
import { NO_THREAD, Unfinished } from "../../worker/task/unfinished.ts"
import { Busy, MappingCalls, PartState, Turn } from "../calls.ts"
import { StoreNotes } from "../exchange/contract.ts"
import type { HeldPart } from "../exchange/exchange.ts"
import { dataBytes } from "../home.ts"
import { NEEDS_RESIZE } from "../../core/mapped-needs.ts"
import { FileTransfer } from "../transfer.ts"
import type { FileCore, LocalBuffers, PartPause, Patience, Publish } from "./contract.ts"
import { SteppedResize } from "./resize.ts"
import { PartWait } from "./wait.ts"

/** What `mapping_part` writes at the start of the stage, where the input of the call can be. */
const PART_BYTES = 11 * BigUint64Array.BYTES_PER_ELEMENT
/** What an attempt to take a part answers beside an errno, which is above 0. */
export const Taken = { Held: 0, HasToWait: -1 } as const

interface Hold {
  readonly caller: number
  readonly part: number
  file?: HeldPart
}

/**
 * File calls whose bytes are in shared parts. The kernel answers which part it needs, and the same call made again under its Busy
 * says what to copy. A Worker has one part at a time, and nothing suspends while it does.
 */
export class FileParts {
  readonly calls: MappingCalls
  private readonly transfer: FileTransfer
  private readonly input = new Uint8Array(PART_BYTES)
  private hold: Hold | undefined
  /** From the call's own change of the file until its bytes are there, or its program can't go on. */
  private isCopying = false
  private readonly waits = new WeakMap<Unfinished, PartWait>()
  /** The wait of the last look, when that wasn't the last one. */
  private blocked: PartWait | undefined

  constructor(
    private readonly core: FileCore,
    private readonly buffers: LocalBuffers,
    private readonly publish: Publish,
    private readonly patience: Patience,
  ) {
    this.calls = new MappingCalls(core)
    this.transfer = new FileTransfer(core.stage)
  }

  /** Directly after a call that has answered `NEEDS`, or that has more to do. */
  need(): number {
    return this.transfer.need()
  }

  /** The same, when the call has changed nothing because the new length of the file takes several steps. */
  resizeOf(caller: number, fd: number): SteppedResize | undefined {
    if (this.need() !== NEEDS_RESIZE) return undefined
    return new SteppedResize(this.core, caller, fd)
  }

  /** `Taken`, or a positive errno. It changes neither the stage nor what the kernel has noted that it needs. */
  take(caller: number, part: number): number {
    for (;;) {
      const taken = this.tryTake(caller, part)
      if (taken !== Answer.BUSY) return taken
      this.core.around.awaitLock()
    }
  }
  /** The same once. `BUSY` when somebody has the kernel lock, and then nothing is held here. */
  tryTake(caller: number, part: number): number {
    // A call that was cut off may have had no stack to give it back.
    this.drop()
    const buffer = this.buffers.get(part)
    if (!buffer) return Taken.HasToWait
    const held = this.calls.call("mapping_busy", caller, part, Busy.Take)
    if (held === Answer.BUSY) return held
    if (held > 0 || held === -EAGAIN) return Taken.HasToWait
    if (held < 0) return -held
    this.hold = { caller, part }
    try {
      const taken = this.check(this.hold, buffer)
      if (taken !== Taken.Held) this.drop()
      return taken
    } catch (error) {
      this.drop()
      throw error
    }
  }
  private check(hold: Hold, buffer: SharedArrayBuffer): number {
    const { caller, part } = hold
    if (this.buffers.get(part) !== buffer) return Taken.HasToWait
    const { calls, input } = this
    const { stage } = this.core
    input.set(stage.subarray(0, PART_BYTES))
    const state = calls.call("mapping_part", caller, part)
    const row = state === PartState.Full ? calls.part() : undefined
    stage.set(input)
    if (state === Answer.BUSY) return state
    if (state < 0) return -state
    if (!row) return Taken.HasToWait
    if (dataBytes(buffer) !== row.pieces * StoreNotes.piece)
      throw new RangeError("Shared file buffer does not fit its part")
    hold.file = this.publish(caller, part, buffer, row.brings)
    return Taken.Held
  }

  /** The bytes of the part that is held. */
  get home(): SharedArrayBuffer {
    return this.held().buffer
  }
  private held(part = this.hold?.part): HeldPart {
    const { hold } = this
    if (!hold?.file || hold.part !== part) throw new Error("This shared file part is not held")
    return hold.file
  }

  /** Directly after the one call that was made with the part. Gives it back, whatever happens. */
  finish(caller: number, part: number, answer: number, write: boolean): void {
    const file = this.held(part)
    this.isCopying = true
    try {
      this.transfer.finish(answer, part, file, write)
    } catch (error) {
      if (write && answer >= 0) this.tear(caller)
      throw error
    } finally {
      this.isCopying = false
      this.release()
    }
  }
  release(): void {
    const { hold } = this
    if (hold && this.letGo(hold) !== Answer.DONE)
      throw new Error("Could not release the shared file buffer")
  }
  /** For a call that was cut off. It never fails, but it may run out of stack, and then the next one does it. When `finish` is cut off,
   * that gives the part back itself, because others may see the bytes only after the program is torn. */
  drop(): void {
    if (this.hold && !this.isCopying) this.letGo(this.hold)
  }
  private letGo({ caller, part }: Hold): number {
    // Not through `whole`, which comes here when something goes wrong.
    const { mapping_busy } = this.core.kernel as { mapping_busy(...words: number[]): number }
    const answer = mapping_busy(caller, part, Busy.Release)
    this.hold = undefined
    return answer
  }
  /** The file has changed, but some of its bytes may be the old ones. No thread of the program may go on with them. This gives back
   * Busy too. A process of the page has no memory that this could be for, so there it doesn't matter that nobody waits. */
  private tear(caller: number): void {
    const { around } = this.core
    for (;;) {
      const answer = this.calls.call("mapping_turn", caller, Turn.Torn, 0)
      if (answer === Answer.DONE) this.hold = undefined
      if (answer !== Answer.BUSY || !around.mutex.mayPark) return
      around.awaitLock()
    }
  }

  /**
   * Makes a call that a Worker or the page makes by itself. `attempt` makes it once, with all that it puts on the stage. It answers
   * what that does, or `BLOCK` when `by.waiter` has to wait for the part. The same call comes here again then.
   */
  through(by: Unfinished, attempt: () => number, write: boolean): number {
    const caller = this.callerOf(by)
    for (;;) {
      const first = attempt()
      const part = this.transfer.needed(first)
      if (part === 0) return first
      const taken = this.tryTake(caller, part)
      if (taken === Taken.Held) {
        const answer = this.again(caller, part, attempt, write)
        // Any other need is the caller's, and it has to see this very answer.
        if (this.transfer.needed(answer) === 0) return answer
      } else if (taken === Taken.HasToWait) {
        const why = this.look(by, part)
        if (why !== Answer.DONE) return why
      } else return taken === Answer.BUSY ? taken : -taken
    }
  }
  private again(caller: number, part: number, attempt: () => number, write: boolean): number {
    // After an exception there is nothing to copy.
    let answer: number = Answer.BUSY
    try {
      answer = attempt()
    } finally {
      this.finish(caller, part, answer, write)
    }
    return answer
  }

  /** One look, see `PartWait`. The next one of the same call goes on where this one was. */
  look(by: Unfinished, part: number): number {
    const known = this.waits.get(by)
    const isSame = known?.part === part
    if (!isSame) known?.end()
    const wait = isSame ? known : this.waitFor(by, part)
    this.waits.set(by, wait)
    const answer = wait.look()
    this.blocked = answer === BLOCK ? wait : undefined
    if (answer !== BLOCK) this.waits.delete(by)
    return answer
  }
  /** Another call begins, and the last look was not for that. */
  forgetLook(): void {
    this.blocked = undefined
  }
  /** What the last look has to wait for, when that isn't the disk. */
  get pause(): PartPause | undefined {
    return this.blocked?.pause
  }
  /** Whether the last look has to wait for somebody else's Busy or for a buffer, and for nothing that it has asked the disk. */
  get waitsForOthers(): boolean {
    return this.pause !== undefined && !this.blocked!.loads
  }
  waitFor(by: Unfinished, part: number): PartWait {
    // What it asks the disk is no question of the call itself, which counts those.
    const own = new Unfinished(by.waiter)
    return new PartWait(this.calls, this.callerOf(by), this.buffers, this.patience, own, part)
  }
  /** For what is done for no process, it makes no difference which one that says. */
  private callerOf({ waiter }: Unfinished): number {
    return this.core.caller(waiter === NO_THREAD ? 0 : waiter)
  }
}
