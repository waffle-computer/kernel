/**
 * The shared memory of one system in the page's ledger. An engine may keep shared memory as long as any Worker has it, so it counts
 * until the browser says that all Workers of the system are gone, also when the runtime ended long before.
 */
import { bytes, pages } from "../../../memory/platform.ts"
import type { RuntimeReservations } from "../../../memory/reservations.ts"
import { reservationUpdates } from "../../../memory/runtime-budget.ts"
import type { DiskDropped, DropDisk } from "../disk-messages.ts"
import type { KernelLayout } from "../../tables/memory.ts"

const LABEL = "control"
/** How long a disk has to answer before the page ends it and checks its lifetime lock. */
const DROP_LIMIT_MS = 1000

export class CountedMemory {
  private readonly made: SharedArrayBuffer[] = []
  private isUsed = false
  private isOver = false
  private readonly pending = new Set<Worker>()
  /** Somebody has the memory whose lock the system observes. Only the release of that lock proves that it is gone. */
  private isShared = false
  private unfollow: (() => void) | undefined

  constructor(readonly ledger: RuntimeReservations) {}

  /** The tables of a system, as `newMemory` makes them. Throws when the page may not have so much. */
  makeTables({ base, bytes: more }: KernelLayout): SharedArrayBuffer {
    return this.make(base * Int32Array.BYTES_PER_ELEMENT + more)
  }
  /** Throws when the page may not have so many bytes more. */
  make(length: number): SharedArrayBuffer {
    this.mustGoOn()
    const buffer = this.ledger.buffer(LABEL, { kind: "fixed-buffer", length: bytes(length) })
    this.made.push(buffer)
    this.isUsed = true
    return buffer
  }
  /** For a fixed buffer that somebody else makes. Release it early only when no Worker uses it any more. */
  add(length: number): () => void {
    this.mustGoOn()
    const kept = this.ledger.reserveBuffers([{ kind: "fixed-buffer", length: bytes(length) }])
    this.isUsed = true
    return () => kept.release()
  }
  /** The Rust tables and shared program memories stay until the last Worker exits. Safari reserves the whole maximum. */
  addWasm(maximum: number): void {
    this.mustGoOn()
    this.ledger.reserveBuffers([{ kind: "growable", maximumPages: pages(maximum) }])
    this.isUsed = true
  }
  /** Tells how much the page has reserved, now and after each change, as long as the system goes on. */
  follow(publish: (reservedBytes: number) => void): void {
    this.unfollow = reservationUpdates(this.ledger)?.(publish)
  }
  /** From here on the ledger keeps nothing of the system, however long its memory counts. */
  stopFollowing(): void {
    this.unfollow?.()
    this.unfollow = undefined
  }
  /** What came later would count for good. */
  private mustGoOn(): void {
    if (this.isOver) throw new Error("this runtime's memory was given back")
  }
  /** Preparation and setup can send the same memory to the same Worker. A replacement is another receiver. */
  sentToDisk(worker: Worker): void {
    this.mustGoOn()
    this.pending.add(worker)
  }
  /** From now on a Worker has the memory whose lock the system observes from the start. */
  sentToWorker(): void {
    this.isShared = true
  }
  /** From go-ahead the system observes the disk's lifetime lock like those of the other Workers. */
  diskTookOver(worker: Worker): void {
    if (this.pending.delete(worker)) this.isShared = true
  }
  /** Before go-ahead a reply returns the references. Only a Worker that got setup could hold a lock. */
  endDisk(worker: Worker, whenGone?: (over: AbortSignal) => Promise<void>): void {
    if (!this.pending.has(worker)) return worker.terminate()
    let checking: AbortController | undefined
    const released = (): void => {
      if (!this.pending.delete(worker)) return
      clearTimeout(limit)
      worker.onmessage = null
      if (checking) checking.abort()
      else worker.terminate()
      this.releaseIfOver()
    }
    const stop = (): void => {
      if (!whenGone) return released()
      checking = new AbortController()
      worker.terminate()
      // A late reply still counts, even when the browser can't answer about the lock.
      void whenGone(checking.signal).then(released, () => {})
    }
    // A busy page can run an overdue timer ahead of an answer already in its queue.
    let limit = setTimeout(() => {
      limit = setTimeout(stop)
    }, DROP_LIMIT_MS)
    worker.onerror = null
    worker.onmessage = ({ data }: MessageEvent<DiskDropped>) => {
      if (data?.dropped) released()
    }
    try {
      worker.postMessage({ drop: true } satisfies DropDisk)
    } catch {
      clearTimeout(limit)
      stop()
    }
  }
  /** The system is over. Memory that somebody had counts for good when nobody can prove that all of them are gone. */
  end(locksReleased = true): void {
    if (this.isOver) return
    this.isOver = true
    this.stopFollowing()
    if (locksReleased) this.isShared = false
    if (this.isShared) this.keepForGood()
    this.releaseIfOver()
  }
  /** Else the charge would go once the page itself has let go of a buffer, and a Worker can still have it then. */
  private keepForGood(): void {
    for (const buffer of this.made.splice(0)) this.ledger.charge(LABEL, buffer)?.unproven()
  }
  private releaseIfOver(): void {
    if (!this.isOver || this.pending.size || this.isShared) return
    for (const buffer of this.made.splice(0)) this.ledger.release(LABEL, buffer)
    this.ledger.dispose()
  }
  /** For a runtime whose system never began. One that did ends it by itself. */
  endUnused(): void {
    if (!this.isUsed) this.end()
  }
}
