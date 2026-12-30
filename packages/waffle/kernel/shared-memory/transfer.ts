import { AREA } from "../core/area.ts"
import { Answer } from "../core/shared-numbers.ts"
import { dataBytes } from "./home.ts"
import { StoreNotes } from "./exchange/contract.ts"
import type { HeldPart } from "./exchange/exchange.ts"

// The non-disk needs from core/src/needs.rs. The first word of OUT
// belongs to the operation itself, including the installation list cursor.
const MAPPING = -(2 ** 31) + 2
const TRANSFER = MAPPING + 1
const RESIZE = TRANSFER + 1
/** In the place of a part: a change of size reaches over several of them. */
export const NEEDS_RESIZE = -1
const OFFSET = AREA.OUT + Uint32Array.BYTES_PER_ELEMENT
const ZEROS = OFFSET + Uint32Array.BYTES_PER_ELEMENT
const BYTES = ZEROS + Uint32Array.BYTES_PER_ELEMENT

/** Consume the result of exactly one file call before the stage is reused. */
export class FileTransfer {
  private readonly area: DataView

  constructor(private readonly stage: Uint8Array) {
    this.area = new DataView(stage.buffer, stage.byteOffset - AREA.STAGE, AREA.BYTES)
  }

  /** The part that the last call has named, `NEEDS_RESIZE`, or 0. Only directly after `NEEDS` or a success that has more to do. After
   * any other answer the tag can be that of an earlier call. */
  need(): number {
    const tag = this.area.getInt32(AREA.NEED_FIRST, true)
    if (tag === RESIZE) return NEEDS_RESIZE
    return tag === MAPPING ? this.area.getUint32(AREA.NEED_COUNT, true) : 0
  }

  /** The part, for a call that has to be made again with it. */
  needed(answer: number): number {
    return answer === Answer.NEEDS ? Math.max(0, this.need()) : 0
  }

  /** Called synchronously under the very same Busy as the successful retry.
   * A retry can have found an ordinary page, a different descriptor or EOF. */
  finish(answer: number, part: number, file: HeldPart, write: boolean): void {
    const { area, stage } = this
    if (answer < 0 || area.getInt32(AREA.NEED_FIRST, true) !== TRANSFER) return
    if (area.getUint32(AREA.NEED_COUNT, true) !== part)
      throw new Error("Mapping transfer does not belong to the held part")
    const start = area.getUint32(OFFSET, true)
    const zeros = area.getUint32(ZEROS, true)
    const bytes = area.getUint32(BYTES, true)
    const end = start + zeros + bytes
    const size = dataBytes(file.buffer)
    if (end > size || bytes > stage.length || (!write && zeros))
      throw new RangeError("Invalid shared file transfer")
    if (end === start) return
    if (!write) {
      stage.set(new Uint8Array(file.buffer, start, bytes))
      return
    }

    // Publish the stamp and every affected note before any byte can change.
    const marks = new BigUint64Array(file.buffer, size)
    marks.fill(
      file.raise(),
      Math.floor(start / StoreNotes.piece),
      Math.ceil(end / StoreNotes.piece),
    )
    const data = new Uint8Array(file.buffer, 0, size)
    if (zeros) data.fill(0, start, start + zeros)
    if (bytes) data.set(stage.subarray(0, bytes), start + zeros)
  }
}
