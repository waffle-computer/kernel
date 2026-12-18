import {
  Uint8ArrayConstructor,
  atomicsAdd,
  atomicsCompareExchange,
  atomicsLoad,
  atomicsNotify,
  atomicsStore,
  pipePause,
  typedArrayLength,
  typedArraySet,
  typedArraySubarray,
} from "../intrinsics.ts"
import type { PipeState } from "../pipes.js"
import { NO_DEMAND, PipeControl, PipeErrno } from "./control.js"
import { low, recordCounter, stopped } from "./cursor-word.js"
import { Section, WholeWrite, type HeldSection, type Ring } from "./ring.js"
import { ringForEach, ringSome } from "./ring-list.js"

const INFLIGHT = 1 << 30

/** Created only on promotion. The supervisor owns the staged tail and the one outstanding delivery. */
export class PipeDelivery {
  private readerCursor = 0
  private pending?: Uint8Array
  private pendingAt = 0
  private pendingTicket = 0n
  private delivery?: { ring: Ring; incarnation: number }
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
  private recoverDelivery(delivery: { ring: Ring; incarnation: number }): boolean {
    const ring = delivery.ring
    const section = ring.enter(delivery.incarnation, this.state.reservationOwner)
    if (section === Section.NONE) {
      this.delivery = undefined
      return true
    }
    try {
      return this.recoverEntered(ring)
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
  private recoverEntered(ring: Ring): boolean {
    if (!ring.available) return this.retire(ring)
    const alive = this.state.readerAlive(ring)
    const otherDemand = ringSome(
      this.state.readers,
      (candidate) =>
        candidate !== ring &&
        this.state.readerAlive(candidate) &&
        atomicsLoad(candidate.demand, 0) > NO_DEMAND,
    )
    if (alive && !otherDemand) return false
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
    if (!ring.available) this.retire(ring)
    this.state.signal()
    return true
  }
  /** Take a delivery ring's head record back, ahead of any staged bytes. */
  private reclaimHead(ring: Ring, head: NonNullable<ReturnType<Ring["head"]>>): number {
    const copy = new Uint8ArrayConstructor(Math.min(head.remaining, 65536))
    const count = ring.read([copy], true)
    if (count <= 0) return count
    const tail = this.pending
      ? typedArraySubarray(this.pending, this.pendingAt)
      : new Uint8ArrayConstructor()
    const recovered = new Uint8ArrayConstructor(count + typedArrayLength(tail))
    typedArraySet(recovered, typedArraySubarray(copy, 0, count))
    typedArraySet(recovered, tail, count)
    this.pending = recovered
    this.pendingAt = 0
    this.pendingTicket = head.ticket
    atomicsStore(this.state.control, PipeControl.STAGED, typedArrayLength(recovered))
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
  private stageDelivery(budget: number): boolean {
    if (this.pending) return true
    const source = this.state.source(true)
    if (!source) return false
    const count = this.handoff(() => this.stage(source, budget))
    if (count <= 0) return false
    this.state.signal()
    return true
  }
  private stage(source: NonNullable<ReturnType<PipeState["source"]>>, budget: number): number {
    const chunk = new Uint8ArrayConstructor(Math.min(source.record.remaining, budget, 65536))
    const count = this.state.consume(source, [chunk], true)
    if (count <= 0) return count
    pipePause("relay.staged")
    this.pending = typedArraySubarray(chunk, 0, count)
    this.pendingAt = 0
    this.pendingTicket = source.record.ticket
    atomicsStore(this.state.control, PipeControl.STAGED, count)
    return count
  }
  private deliver(destination: { ring: Ring; incarnation: number; budget: number }): boolean {
    const ring = destination.ring
    if (!this.stageDelivery(destination.budget)) {
      atomicsStore(ring.demand, 0, destination.budget)
      return false
    }
    const pending = this.pending!
    const piece = typedArraySubarray(
      pending,
      this.pendingAt,
      this.pendingAt + Math.min(destination.budget, 65536),
    )
    pipePause("relay.deliver")
    const delivered = this.handoff(() => this.publish(destination, pending, piece))
    if (delivered <= 0) return delivered !== -PipeErrno.AGAIN
    if (this.pendingAt === typedArrayLength(pending)) this.pending = undefined
    this.delivery = { ring, incarnation: destination.incarnation }
    this.state.signal()
    return true
  }
  /** Publish a staged piece to a delivery ring, then uncount what it accepted. */
  private publish(
    destination: { ring: Ring; incarnation: number; budget: number },
    pending: Uint8Array,
    piece: Uint8Array,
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
    atomicsStore(ring.demand, 0, delivered === -PipeErrno.AGAIN ? destination.budget : NO_DEMAND)
    if (delivered <= 0) return delivered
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
        atomicsLoad(ring.demand, 0) & INFLIGHT ||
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
