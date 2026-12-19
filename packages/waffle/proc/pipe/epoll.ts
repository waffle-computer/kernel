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

/** Bytes after which a 32-bit byte count comes back to the same value. */
const COUNTED_BYTES = 2 ** 32

/**
 * How many scans found news for a reader: bytes a writer published, or a step of the handoff word (a
 * relay delivery, or a short read that left bytes behind). The two are compared apart, because in one
 * sum a step could make up for bytes that a wrapped count lacks.
 *
 * The byte count alone looks the same after exactly 4 GiB without an edge. Each write takes a ticket
 * and carries at most one capacity, so that many bytes need many tickets, whose 64-bit count does not
 * wrap. Half as many already count as news, since some writes may have taken theirs before the last
 * edge. Writes that find the pipe full take tickets too, so very many of those can be an early edge.
 */
export class ReadableEdges {
  private count = 0
  private published = 0
  private handoff = 0
  private tickets = 0n
  private readonly wrapTickets: number

  constructor(capacity: number) {
    this.wrapTickets = COUNTED_BYTES / capacity / 2
  }

  /** The count after one more scan. */
  scan(published: number, handoff: number, tickets: bigint): number {
    if (
      published === this.published &&
      handoff === this.handoff &&
      tickets - this.tickets < this.wrapTickets
    )
      return this.count
    this.published = published
    this.handoff = handoff
    this.tickets = tickets
    this.count = (this.count + 1) | 0
    return this.count
  }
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
