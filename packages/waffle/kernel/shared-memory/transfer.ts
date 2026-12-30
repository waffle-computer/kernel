import { AREA } from "../core/area.ts"
import { Answer } from "../core/shared-numbers.ts"
import { StoreNotes } from "./exchange/contract.ts"
import type { HeldPart } from "./exchange/exchange.ts"

// The two non-disk needs from core/src/needs.rs. The first word of OUT
// belongs to the operation itself, including the installation list cursor.
const MAPPING = -(2 ** 31) + 2
const TRANSFER = MAPPING + 1
const OFFSET = AREA.OUT + Uint32Array.BYTES_PER_ELEMENT
const ZEROS = OFFSET + Uint32Array.BYTES_PER_ELEMENT
const BYTES = ZEROS + Uint32Array.BYTES_PER_ELEMENT
const FILE_NOTE = BigUint64Array.BYTES_PER_ELEMENT

/** Consume the result of exactly one file call before the stage is reused. */
export class FileTransfer {
  private readonly area: DataView

  constructor(private readonly stage: Uint8Array) {
    this.area = new DataView(stage.buffer, stage.byteOffset - AREA.STAGE, AREA.BYTES)
  }

  needed(answer: number): number {
    if (answer !== Answer.NEEDS || this.area.getInt32(AREA.NEED_FIRST, true) !== MAPPING) return 0
    return this.area.getUint32(AREA.NEED_COUNT, true)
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
    const pieces = file.buffer.byteLength / (StoreNotes.piece + FILE_NOTE)
    const size = pieces * StoreNotes.piece
    if (!Number.isInteger(pieces) || end > size || bytes > stage.length || (!write && zeros))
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
