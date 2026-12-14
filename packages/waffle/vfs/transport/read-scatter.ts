import { workerWrites } from "../../proc/intrinsics/core.js"
import { scatterIntoIovecs, type IovecCursor } from "./codec.js"

/**
 * The lane permits exactly one synchronous call. Reserve one frame (at most
 * LANE_PAYLOAD_BYTES) by keeping ackReadFrame's existing pre-CAS copy and the
 * unadvanced cursor. No allocation or blocking between the ACK and doorbell.
 */
export class ReadScatter {
  readonly cursor: IovecCursor = { index: 0, offset: 0 }
  private held?: Uint8Array

  constructor(private readonly iovecs: readonly Uint8Array[]) {}

  reserve(): void {
    if (!this.held) return
    // The next frame must stay with the kernel until this attempt has failed.
    if (workerWrites && !workerWrites.tryResume()) workerWrites.refuse()
    this.finish()
  }

  readonly accept = (chunk: Uint8Array): void => {
    if (workerWrites && !workerWrites.tryResume()) {
      this.held = chunk
      return
    }
    this.scatter(chunk)
  }

  /** Release can wake the Worker before the next input byte arrives. */
  flushIfReleased(): void {
    if (!this.held || !workerWrites?.tryResume()) return
    this.finish()
    workerWrites.park()
  }

  finish(): void {
    workerWrites?.resume()
    if (!this.held) return
    this.scatter(this.held)
    this.held = undefined
  }

  private scatter(chunk: Uint8Array): void {
    scatterIntoIovecs(chunk, chunk.byteLength, this.iovecs, this.cursor)
  }
}
