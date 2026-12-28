/**
 * The shared memory of one system in the page's ledger. An engine may keep shared memory as long as any Worker has it, so it counts
 * until the browser says that all Workers of the system are gone, also when the runtime ended long before.
 */
import { bytes } from "../../../memory/platform.ts"
import type { RuntimeReservations } from "../../../memory/reservations.ts"
import type { KernelLayout } from "../../core.ts"

const LABEL = "control"

export class CountedMemory {
  private readonly made: SharedArrayBuffer[] = []
  private isUsed = false
  private isOver = false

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
  /**
   * For memory that somebody else makes. A memory that can grow counts with the most that it may have, because Safari takes all of
   * it at once. Answers how to give it back before the end, when no Worker uses it any more.
   */
  add(length: number): () => void {
    this.mustGoOn()
    const kept = this.ledger.reserveBuffers([{ kind: "fixed-buffer", length: bytes(length) }])
    this.isUsed = true
    return () => kept.release()
  }
  /** What came later would count for good. */
  private mustGoOn(): void {
    if (this.isOver) throw new Error("this runtime's memory was given back")
  }
  /** Nobody has any of it any more. */
  end(): void {
    if (this.isOver) return
    this.isOver = true
    for (const buffer of this.made.splice(0)) this.ledger.release(LABEL, buffer)
    this.ledger.dispose()
  }
  /** For a runtime whose system never began. One that did ends it by itself. */
  endUnused(): void {
    if (!this.isUsed) this.end()
  }
}
