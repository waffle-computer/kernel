/**
 * The shared memory of one system in the page's ledger. An engine may keep shared memory as long as any Worker has it, so it counts
 * until the browser says that all Workers of the system are gone, also when the runtime ended long before.
 */
import { bytes } from "../../memory/platform.ts"
import type { AttachHeadroom, RuntimeReservations } from "../../memory/reservations.ts"
import type { KernelLayout } from "../core.ts"

const LABEL = "control"

export class CountedMemory {
  private readonly made: SharedArrayBuffer[] = []
  private readonly elsewhere: AttachHeadroom[] = []
  private isOver = false

  constructor(readonly ledger: RuntimeReservations) {}

  private get isUsed(): boolean {
    return this.made.length + this.elsewhere.length > 0
  }
  /** The tables of a system, as `newMemory` makes them. Throws when the page may not have so much. */
  makeTables({ base, bytes: more }: KernelLayout): SharedArrayBuffer {
    return this.make(base * Int32Array.BYTES_PER_ELEMENT + more)
  }
  private make(length: number): SharedArrayBuffer {
    this.mustGoOn()
    const buffer = this.ledger.buffer(LABEL, { kind: "fixed-buffer", length: bytes(length) })
    this.made.push(buffer)
    return buffer
  }
  /** For memory that somebody else makes. A memory that can grow counts with the most that it may have, because Safari takes all of it at once. */
  add(length: number): void {
    this.mustGoOn()
    const room = this.ledger.reserveBuffers([{ kind: "fixed-buffer", length: bytes(length) }])
    this.elsewhere.push(room)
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
    for (const room of this.elsewhere.splice(0)) room.release()
    this.ledger.dispose()
  }
  /** For a runtime whose system never began. One that did ends it by itself. */
  endUnused(): void {
    if (!this.isUsed) this.end()
  }
}
