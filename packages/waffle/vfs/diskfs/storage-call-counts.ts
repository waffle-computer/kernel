import { allocateSharedControl } from "../../memory/allocator.js"
import type { BufferCharge, RuntimeReservations } from "../../memory/reservations.js"
import { bytes } from "../../memory/platform.js"

/** One OPFS I/O Worker's count of its settled storage calls, which that Worker's page side owns. */
export interface StorageCallCount {
  readonly buffer: SharedArrayBuffer
  /** The Worker received the buffer, so its charge waits for proof of the Worker's exit. */
  posted(): void
  /** The Worker exited, or never received the buffer. */
  exited(): void
  /** The Worker's exit can never be proven. */
  unproven(): void
}

/**
 * One filesystem's storage call counts. Each OPFS I/O Worker has a word that only it writes, so no
 * Worker can undo another's count.
 */
export class StorageCallCounts {
  private readonly counting = new Set<Int32Array>()
  /** What the Workers that exited had counted, so the total never falls. */
  private exitedCalls = 0

  constructor(
    private readonly reservations: RuntimeReservations | undefined,
    /** The Workers come from the embedder, who can keep what they are posted. */
    private readonly embedderWorkers: boolean,
  ) {}

  /** The count for one Worker about to be created. */
  add(): StorageCallCount {
    const { buffer, charge } = this.allocate()
    const count = new Int32Array(buffer)
    this.counting.add(count)
    return {
      buffer,
      posted: () => {
        charge?.defer()
        if (this.embedderWorkers) charge?.expose()
      },
      exited: () => {
        if (!this.counting.delete(count)) return
        this.exitedCalls += Atomics.load(count, 0)
        charge?.undefer()
        charge?.release()
      },
      unproven: () => charge?.unproven(),
    }
  }

  /** Changes whenever a call of any Worker settles. */
  total(): number {
    let calls = this.exitedCalls
    for (const count of this.counting) calls += Atomics.load(count, 0)
    return calls
  }

  private allocate(): { readonly buffer: SharedArrayBuffer; readonly charge?: BufferCharge } {
    const length = Int32Array.BYTES_PER_ELEMENT
    if (!this.reservations) return { buffer: allocateSharedControl(length) }
    const buffer = this.reservations.buffer("control", {
      kind: "fixed-buffer",
      length: bytes(length),
    })
    return { buffer, charge: this.reservations.charge("control", buffer) }
  }
}
