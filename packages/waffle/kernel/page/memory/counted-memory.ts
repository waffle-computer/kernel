/**
 * The shared memory of one system in the page's ledger. An engine may keep shared memory as long as any Worker has it, so it counts
 * until the browser says that all Workers of the system are gone, also when the runtime ended long before.
 */
import { bytes, pages } from "../../../memory/platform.ts"
import type { RuntimeReservations } from "../../../memory/reservations.ts"
import type { DiskDropped, DropDisk } from "../disk-messages.ts"
import type { KernelLayout } from "../../core.ts"

const LABEL = "control"
/** Stop a silent Worker, but never use the timeout as proof that its memory is free. */
const DROP_LIMIT_MS = 1000

export class CountedMemory {
  private readonly made: SharedArrayBuffer[] = []
  private isUsed = false
  private isOver = false
  private pending?: Set<Worker>
  private diskHasLock = false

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
  /** What came later would count for good. */
  private mustGoOn(): void {
    if (this.isOver) throw new Error("this runtime's memory was given back")
  }
  /** Preparation and setup can send the same memory to the same Worker. A replacement is another receiver. */
  sentToDisk(worker: Worker): void {
    this.mustGoOn()
    this.pending ??= new Set()
    this.pending.add(worker)
  }
  /** From go-ahead the system observes the disk's lifetime lock like those of the other Workers. */
  diskTookOver(worker: Worker): void {
    if (this.pending?.delete(worker)) this.diskHasLock = true
  }
  /** Before go-ahead only a reply can return the charge. A missing reply must not delay disposal. */
  endDisk(worker: Worker): void {
    if (!this.pending?.has(worker)) return worker.terminate()
    const stop = (): void => {
      clearTimeout(limit)
      worker.onmessage = null
      worker.terminate()
    }
    const limit = setTimeout(stop, DROP_LIMIT_MS)
    worker.onerror = null
    worker.onmessage = ({ data }: MessageEvent<DiskDropped>) => {
      if (!data?.dropped) return
      stop()
      if (this.pending?.delete(worker) && this.isOver && !this.pending.size && !this.diskHasLock) this.release()
    }
    try {
      worker.postMessage({ drop: true } satisfies DropDisk)
    } catch {
      stop()
    }
  }
  /** The system is over. An unobservable holder keeps its charge. */
  end(locksReleased = true): void {
    if (this.isOver) return
    this.isOver = true
    if (locksReleased) this.diskHasLock = false
    if (!this.pending?.size && !this.diskHasLock) this.release()
  }
  private release(): void {
    for (const buffer of this.made.splice(0)) this.ledger.release(LABEL, buffer)
    this.ledger.dispose()
  }
  /** For a runtime whose system never began. One that did ends it by itself. */
  endUnused(): void {
    if (!this.isUsed) this.end()
  }
}
