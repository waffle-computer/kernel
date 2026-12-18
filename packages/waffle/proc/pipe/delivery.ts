import {
  Uint8ArrayConstructor,
  atomicsAdd,
  atomicsCompareExchange,
  atomicsLoad,
  atomicsNotify,
  atomicsStore,
  mathMax,
  mathMin,
  pipePause,
  typedArrayLength,
  typedArraySet,
  typedArraySubarray,
} from "../intrinsics.ts"
import type { PipeState } from "../pipes.js"
import { NO_DEMAND, PipeControl, PipeErrno } from "./control.js"
import { low, recordCounter, stopped } from "./cursor-word.js"
import { Section, WholeWrite, type HeldSection, type Ring } from "./ring.js"
import type { PipeSource } from "./source.js"
import { ringForEach, ringSome } from "./ring-list.js"

const INFLIGHT = 1 << 30

/** What `stageDelivery` answers when it staged nothing, or staged bytes a writer may still follow.
 * After the last close it answers instead how many bytes a full delivery holds. */
const Staged = { NOTHING: -1, OPEN: 0 } as const
/** Pipefuls the relay may stage after a FIFO's last close. A full ring can come on top, so a FIFO
 * holds about three, however often its writers come back. */
const STAGED_PIPES = 2

/** The one delivery a reader has not finished: its ring and how many bytes it got. */
interface Delivery {
  readonly ring: Ring
  readonly incarnation: number
  readonly bytes: number
}

/** Created only on promotion. The supervisor owns the staged tail and the one outstanding delivery. */
export class PipeDelivery {
  private readerCursor = 0
  private pending?: Uint8Array
  private pendingAt = 0
  private pendingTicket = 0n
  private delivery?: Delivery
  /** The admission generation the last staging saw. */
  private admissions = 0
  /** How often an unread delivery was taken back since a reader last consumed anything. */
  private takenBack = 0
  /** Pumps for which the outstanding delivery stays with its reader though another one asks. */
  private patience = 0
  constructor(
    private readonly state: PipeState,
    private readonly reopenable: boolean,
  ) {}
  pump(): void {
    // A writer returned after `endDelivery`, and may already have written and closed again:
    // restart the held readers before delivering to them.
    if (this.reopenable && !this.deliveryEnded())
      ringForEach(this.state.readers, (ring) => this.restartDelivery(ring))
    for (let step = 0; step < 64; step++) {
      if (this.delivery && !this.recoverDelivery(this.delivery)) break
      const destination = this.selectDelivery()
      if (!destination) break
      try {
        if (!this.deliver(destination)) break
      } finally {
        destination.ring.leave(destination.section)
      }
    }
    if (this.deliveryEnded()) ringForEach(this.state.readers, (ring) => this.endDelivery(ring))
  }
  /** Every writer has closed and the relay holds nothing more to deliver. */
  private deliveryEnded(): boolean {
    return !this.pending && this.state.eof() && this.state.relayTotal() === 0
  }
  private recoverDelivery(delivery: Delivery): boolean {
    const ring = delivery.ring
    const section = ring.enter(delivery.incarnation, this.state.reservationOwner)
    if (section === Section.NONE) {
      this.delivery = undefined
      return true
    }
    try {
      return this.recoverEntered(delivery)
    } finally {
      ring.leave(section)
    }
  }
  /** A delivery ring is done: the relay, its only producer, returns every page it holds. */
  private retire(ring: Ring): boolean {
    this.delivery = undefined
    if (ring.sweep(true)) this.state.signal()
    return true
  }
  /**
   * Whether the outstanding delivery stays with its live reader. The reader may ask to swap it for
   * a larger one, which it gets at once. When another reader asks instead, the first swap is
   * immediate too, so a reader that stopped reading never holds bytes back. Each further one
   * without any byte consumed waits a pump longer. Readers that keep asking for the same bytes
   * therefore cannot take them from each other for ever: one of them gets the time to read.
   */
  private stays(ring: Ring): boolean {
    if (atomicsLoad(ring.demand, 0) > NO_DEMAND) return false
    const contested = ringSome(
      this.state.readers,
      (candidate) =>
        candidate !== ring &&
        this.state.readerAlive(candidate) &&
        atomicsLoad(candidate.demand, 0) > NO_DEMAND,
    )
    if (!contested) return true
    if (this.patience === 0) return false
    this.patience--
    // The asking reader only waits, so this is what runs the next pump.
    this.state.signal()
    return true
  }
  private recoverEntered({ ring, bytes }: Delivery): boolean {
    const unread = ring.available
    if (unread < bytes) this.takenBack = 0
    if (!unread) return this.retire(ring)
    const alive = this.state.readerAlive(ring)
    if (alive && this.stays(ring)) return false
    pipePause("relay.recover")
    if (!alive) {
      ring.freezeWriter()
      ring.freezeReader()
    }
    const head = ring.head()
    if (!head) return this.retire(ring)
    pipePause("relay.head")
    const count = this.handoff(() => this.reclaimHead(ring, head))
    // The owner won the race to this record. Retire a drained ring; otherwise keep it as the
    // outstanding delivery, so no later delivery overtakes the bytes it still holds.
    if (count <= 0) return ring.available ? false : this.retire(ring)
    this.takenBack++
    if (!ring.available) this.retire(ring)
    this.state.signal()
    return true
  }
  /** Take a delivery ring's head record back, ahead of any staged bytes. */
  private reclaimHead(ring: Ring, head: NonNullable<ReturnType<Ring["head"]>>): number {
    const copy = new Uint8ArrayConstructor(head.remaining)
    const count = ring.read([copy], true)
    if (count <= 0) return count
    const tail = this.staged()
    const recovered = new Uint8ArrayConstructor(count + typedArrayLength(tail))
    typedArraySet(recovered, typedArraySubarray(copy, 0, count))
    typedArraySet(recovered, tail, count)
    this.pendingTicket = head.ticket
    this.hold(recovered)
    return count
  }
  /** Run one move of bytes between the places `relayAvailable` sums as a handoff. Readers whose
   * scans overlap it wait on the generation word until it ends. */
  private handoff(move: () => number): number {
    atomicsAdd(this.state.handoff, 0, 1)
    try {
      return move()
    } finally {
      atomicsAdd(this.state.handoff, 0, 1)
      atomicsNotify(this.state.handoff, 0)
    }
  }
  private selectDelivery():
    | { ring: Ring; incarnation: number; budget: number; section: HeldSection }
    | undefined {
    for (let visited = 0; visited < this.state.readers.length; visited++) {
      const index = (this.readerCursor + visited) % this.state.readers.length
      const ring = this.state.readers[index]!
      const incarnation = ring.incarnation
      const section = ring.enter(incarnation, this.state.reservationOwner)
      if (section === Section.NONE) continue
      let budget: number
      try {
        budget = this.claimDemand(ring)
      } catch (error) {
        ring.leave(section)
        throw error
      }
      if (!budget) {
        ring.leave(section)
        continue
      }
      this.readerCursor = (index + 1) % this.state.readers.length
      return { ring, incarnation, budget, section }
    }
    return undefined
  }
  private claimDemand(ring: Ring): number {
    const demand = atomicsLoad(ring.demand, 0)
    if (
      !this.state.readerAlive(ring) ||
      ring.closed ||
      ring.available ||
      demand <= 0 ||
      demand & INFLIGHT
    )
      return 0
    return atomicsCompareExchange(ring.demand, 0, demand, demand | INFLIGHT) === demand ? demand : 0
  }
  /** The bytes taken from the writers and not delivered yet. */
  private staged(): Uint8Array {
    return this.pending
      ? typedArraySubarray(this.pending, this.pendingAt)
      : new Uint8ArrayConstructor()
  }
  private hold(pending: Uint8Array): void {
    this.pending = pending
    this.pendingAt = 0
    atomicsStore(this.state.control, PipeControl.STAGED, typedArrayLength(pending))
  }
  /**
   * Stage `budget` bytes, or all the pipe holds if that is less. After the last close, stage
   * everything and return the writers' pages, so no delivery is cut short for want of pages. A
   * FIFO's writer can come back and fill the pipe again, so there this stops at `STAGED_PIPES`.
   * Beyond that the writers keep their pages, and a delivery can be shorter than the answer.
   */
  private stageDelivery(budget: number): number {
    const source = this.state.sources.pin(true)
    // Most deliveries are one write, which needs no count of the rest and no look for a close.
    const size = source?.record.remaining ?? 0
    if (source && !this.pending && size <= budget && this.state.sources.isNewest(source))
      return this.stage(source, 0, size) ? Staged.OPEN : Staged.NOTHING
    const held = this.pending ? typedArrayLength(this.pending) - this.pendingAt : 0
    this.admissions = atomicsLoad(this.state.control, PipeControl.GENERATION)
    const ended = this.state.eof()
    const queued = source ? this.state.queued() : 0
    const total = held + queued
    const all = ended && (!this.reopenable || total <= STAGED_PIPES * this.state.capacity)
    const count = all ? queued : mathMin(mathMax(budget - held, 0), queued)
    const staged = source !== undefined && count > 0 && this.stage(source, held, count)
    if (all) ringForEach(this.state.writers, (ring) => ring.sweepEnded(this.state.reservationOwner))
    if (!staged && !held) return Staged.NOTHING
    return ended ? mathMin(budget, total) : Staged.OPEN
  }
  private stage(source: PipeSource, held: number, count: number): boolean {
    if (this.handoff(() => this.moveToStage(source, held, count)) <= 0) return false
    this.state.signal()
    return true
  }
  /** Append up to `count` bytes, from `source` on, to the `held` staged ones. */
  private moveToStage(source: PipeSource, held: number, count: number): number {
    const pending = new Uint8ArrayConstructor(held + count)
    const into = held ? typedArraySubarray(pending, held) : pending
    const taken = this.state.sources.takeFrom(source, [into], count, true)
    if (taken <= 0) return taken
    pipePause("relay.staged")
    if (held) typedArraySet(pending, this.staged())
    if (!held) this.pendingTicket = source.record.ticket
    this.hold(typedArraySubarray(pending, 0, held + taken))
    return taken
  }
  private deliver(destination: { ring: Ring; incarnation: number; budget: number }): boolean {
    const ring = destination.ring
    const staged = this.stageDelivery(destination.budget)
    if (staged === Staged.NOTHING) {
      atomicsStore(ring.demand, 0, destination.budget)
      return false
    }
    const pending = this.pending!
    const piece = typedArraySubarray(pending, this.pendingAt, this.pendingAt + destination.budget)
    pipePause("relay.deliver")
    const delivered = this.handoff(() => this.publish(destination, pending, piece, staged))
    if (delivered <= 0) return delivered !== -PipeErrno.AGAIN
    if (this.pendingAt === typedArrayLength(pending)) this.pending = undefined
    this.delivery = { ring, incarnation: destination.incarnation, bytes: delivered }
    this.patience = this.takenBack
    this.state.signal()
    return true
  }
  /**
   * Publish a staged piece to a delivery ring, then uncount what it accepted. `full` is what
   * `stageDelivery` answered. A delivery below it is all the relay can do, so it is marked and the
   * next read takes it: asking again would only bring the same one back, for ever.
   */
  private publish(
    destination: { ring: Ring; incarnation: number; budget: number },
    pending: Uint8Array,
    piece: Uint8Array,
    full: number,
  ): number {
    const ring = destination.ring
    const delivered = ring.write(
      [piece],
      () => this.state.readerAlive(ring),
      this.pendingTicket,
      destination.incarnation,
      this.state.reservationOwner,
      WholeWrite.NONE,
    )
    // The outer section also fences demand and delivery bookkeeping after Ring.write leaves.
    // AGAIN means no shared page was free: keep the reader's demand and wait for a release.
    if (delivered <= 0) {
      atomicsStore(ring.demand, 0, delivered === -PipeErrno.AGAIN ? destination.budget : NO_DEMAND)
      return delivered
    }
    // A writer that came back since may have taken the pages: then the next turn stages again.
    const admissions = atomicsLoad(this.state.control, PipeControl.GENERATION)
    ring.answer(delivered < full && admissions === this.admissions ? delivered : 0)
    this.pendingAt += delivered
    atomicsStore(this.state.control, PipeControl.STAGED, typedArrayLength(pending) - this.pendingAt)
    return delivered
  }
  private endDelivery(ring: Ring): void {
    const { mode: section } = ring.enterCurrent(this.state.reservationOwner)
    try {
      if (ring.owner <= 0 || ring.closed) return
      ring.freezeWriter()
      this.state.signal()
    } finally {
      ring.leave(section)
    }
  }
  /**
   * Undo `endDelivery` on a reopenable pipe's held reader once a writer is back. It clears STOP
   * only by one CAS from the exact stopped-and-empty state: no unread delivery, no claimed
   * demand, and the reader still holding references. Anything else is refused, and the next
   * pump tries again. A reader sees the earlier EOF or the new bytes, never EOF after them.
   */
  private restartDelivery(ring: Ring): void {
    const section = ring.enter(ring.incarnation, this.state.reservationOwner)
    if (section === Section.NONE) return
    try {
      const published = ring.load(0)
      const consumed = ring.load(1)
      if (
        !stopped(published) ||
        stopped(consumed) ||
        low(published) !== low(consumed) ||
        recordCounter(published) !== recordCounter(consumed) ||
        atomicsLoad(ring.demand, 0) >= INFLIGHT ||
        !this.state.readerAlive(ring)
      )
        return
      if (!ring.restartWriter(published)) return
      // A last close racing the restart freezes again here, so its STOP stands.
      if (!this.state.readerAlive(ring)) ring.freezeWriter()
      this.state.signal()
    } finally {
      ring.leave(section)
    }
  }
}
