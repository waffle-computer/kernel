import { EAGAIN } from "../../../core/control/errno.ts"
import { PAGE } from "../../tables/store.ts"
import { Answer } from "../../core/shared-numbers.ts"
import { Busy, type MappingCalls, Pages, PartState } from "../calls.ts"
import { StoreNotes } from "../exchange/contract.ts"
import { dataBytes } from "../home.ts"

const PER_PIECE = StoreNotes.piece / PAGE
const BATCH = 64
const NO_STAMP = 0n

export const PageProgress = { More: 1 } as const

/** DONE, More, BUSY for the kernel lock, or a negative errno. A holder is the
 * observed Busy word. A need belongs to this caller, even after suspension. */
export type PageResult<T> = number | { holder: number } | { need: T }

interface Pass<T> {
  readonly calls: MappingCalls
  readonly caller: number
  readonly part: number
  readonly action: Pages
  readonly buffer: SharedArrayBuffer
  current(part: number): SharedArrayBuffer | undefined
  /** Consume NEEDS immediately, e.g. ask_disk or the disk's own request snapshot.
   * Both callbacks run under Busy. Neither may wait or reenter the driver. */
  capture(caller: number, asked: number): T
}

type Snapshot = ReturnType<MappingCalls["part"]>

/** One pass over one delivered buffer. Only the page cursor and stamp survive
 * a wait. A replacement buffer needs a new pass, even at the same part number. */
export class PageTransfer<T> {
  private first = 0
  private stamp: bigint | undefined
  private asked = 0

  constructor(private readonly pass: Pass<T>) {}

  step(): PageResult<T> {
    const { calls, caller, part } = this.pass
    const held = calls.call("mapping_busy", caller, part, Busy.Take)
    if (held > 0) return { holder: held }
    if (held < 0) return held

    let outcome: PageResult<T>
    let released: number
    try {
      const result = this.transfer()
      outcome = result === Answer.NEEDS ? { need: this.pass.capture(caller, this.asked++) } : result
    } finally {
      released = calls.call("mapping_busy", caller, part, Busy.Release)
    }
    if (released !== Answer.DONE) throw new Error("Could not release the shared file buffer")
    return outcome
  }

  private transfer(): number {
    const { calls, caller, part, action, buffer } = this.pass
    if (this.pass.current(part) !== buffer) return -EAGAIN
    const state = calls.call("mapping_part", caller, part)
    if (state < 0) return state
    if (state !== PartState.Ready && state !== PartState.Full) return -EAGAIN
    const row = calls.part()
    if (dataBytes(buffer) !== row.pieces * StoreNotes.piece)
      throw new RangeError("Shared file buffer does not fit its part")

    if (state === PartState.Ready) return action === Pages.Load ? this.load(row) : -EAGAIN
    if (action === Pages.Load) return Answer.DONE
    if (action === Pages.Reserve) return this.reserve(row.pieces * PER_PIECE)
    return this.save(row)
  }

  private pages(count: number, stamp: bigint): number {
    const { calls, caller, part, action } = this.pass
    const done = calls.call("mapping_pages", caller, part, action, this.first, count, stamp)
    if (done < 0) return done
    if (!Number.isInteger(done) || done > count || (done === 0 && count !== 0))
      throw new Error("Invalid shared file page count")
    this.asked = 0
    return done
  }

  private load({ filled, pieces }: Snapshot): number {
    const { calls, buffer } = this.pass
    const stage = calls.stage
    const stop = Math.min(pieces, filled + BATCH / PER_PIECE)
    // A second filler may have finished this piece while our page was on disk.
    const start = filled * PER_PIECE
    if (this.first < start) {
      this.first = start
      this.asked = 0
    }
    for (let piece = filled; piece < stop; piece++) {
      const end = (piece + 1) * PER_PIECE
      while (this.first < end) {
        const done = this.pages(Math.min(end - this.first, stage.length / PAGE), NO_STAMP)
        if (done < 0) return done
        const bytes = done * PAGE
        new Uint8Array(buffer, this.first * PAGE, bytes).set(stage.subarray(0, bytes))
        this.first += done
      }
      // On a lock retry first still points just past the copied piece.
      const ack = this.pages(0, NO_STAMP)
      if (ack !== Answer.DONE) return ack
    }
    return stop === pieces ? Answer.DONE : PageProgress.More
  }

  private reserve(end: number): number {
    if (this.first === end) return Answer.DONE
    const done = this.pages(Math.min(end - this.first, BATCH), this.stamp ?? NO_STAMP)
    if (done === -EAGAIN && this.first > 0) {
      // Backing can disappear and the file grow back to exactly the same size.
      this.stamp = NO_STAMP
      this.first = 0
      this.asked = 0
      return PageProgress.More
    }
    if (done < 0) return done
    this.stamp = this.pass.calls.first()
    this.first += done
    return this.first === end ? Answer.DONE : PageProgress.More
  }

  private save({ brings, saved, pieces }: Snapshot): number {
    const stamp = (this.stamp ??= brings)
    if (stamp <= saved) return Answer.DONE
    const { buffer, calls } = this.pass
    const notes = new BigUint64Array(buffer, pieces * StoreNotes.piece, pieces)
    const end = pieces * PER_PIECE
    const stop = Math.min(end, this.first + BATCH)
    while (this.first < stop) {
      const piece = Math.floor(this.first / PER_PIECE)
      if (notes[piece]! <= saved) {
        this.first = (piece + 1) * PER_PIECE
        this.asked = 0
        continue
      }
      // Recopy even on retry. Both the stage and home can change while waiting.
      calls.stage.set(new Uint8Array(buffer, this.first * PAGE, PAGE))
      const done = this.pages(1, stamp)
      if (done < 0) return done
      this.first += done
    }
    if (this.first < end) return PageProgress.More
    return this.pages(0, stamp)
  }
}
