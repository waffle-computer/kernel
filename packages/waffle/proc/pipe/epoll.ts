/* What an `epoll` scan of a pipe reports, and how it tells one state of the pipe from the next. */

export interface PipeEpollFifoOptions {
  readonly hideHangup: boolean
}

export interface PipeEpollReadiness {
  readonly mask: number
  readonly inSeq: number
  readonly outSeq: number
  readonly errHupSeq: number
}

const CLOSED_GENERATION_MASK = 0x00ff_ffff
const CLOSED_GENERATION_SHIFT = 5
export const PipeClosedBit = {
  DISPOSED: 1,
  EOF: 2,
  READER_HANGUP: 4,
  HAS_READERS: 8,
  /** Every writer closed and the relay has nothing left to deliver. */
  DRAINED: 16,
  HIDE_HANGUP: 0x1000_0000,
} as const

/** `errHupSeq`: a number that changes with the pipe's generation or any of its closed bits. */
export function closedSequence(generation: number, bits: number, hideHangup: boolean): number {
  const state = ((generation & CLOSED_GENERATION_MASK) << CLOSED_GENERATION_SHIFT) | bits
  return state ^ (hideHangup ? PipeClosedBit.HIDE_HANGUP : 0)
}

/**
 * How many times a scan found the write end writable again. Linux wakes writers only when a read
 * makes room in a full pipe, so a read of a pipe with room is no new edge. A pipe that filled
 * and drained between two scans was never seen full: bytes written to and read from it since the
 * last edge stand for that. The ticket count will do for the bytes written: a write takes its
 * ticket inside its section, and the pipe is not writable until that ends.
 *
 * Another writer's page can also make room when it goes back to the pool, without a read. If no
 * scan saw the pipe full before that, the edge waits for the next read.
 */
export class WritableEdges {
  private count = 0
  /** The next writable scan is an edge whatever happened. */
  private due = false
  private attempts = 0
  private consumed = 0

  /** The count after one more scan. `attempts` and `consumed` were read before `writable`. */
  scan(writable: boolean, attempts: number, consumed: number): number {
    if (!writable) {
      this.due = true
      return this.count
    }
    if (!this.due && (attempts === this.attempts || consumed === this.consumed)) return this.count
    this.due = false
    this.attempts = attempts
    this.consumed = consumed
    this.count = (this.count + 1) | 0
    return this.count
  }
}
