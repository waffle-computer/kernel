import { allocateSharedControl } from "../../memory/allocator.js"
import type { BufferCharge, RuntimeReservations } from "../../memory/reservations.js"
import { bytes } from "../../memory/platform.js"

/** The synchronous calls made on one open OPFS file. */
export interface OpfsSyncAccessHandle {
  read(buffer: ArrayBufferView, options?: { at?: number }): number
  write(buffer: ArrayBufferView, options?: { at?: number }): number
  truncate(newSize: number): void
  getSize(): number
  flush(): void
  close(): void
}

/**
 * The page's count for this OPFS I/O Worker, which nothing else writes. Other realms call storage
 * uncounted.
 */
let count: Int32Array | undefined

/**
 * Count this realm's storage calls in `into` as each one settles. While disposal waits, the page
 * reads the count to tell a slow disk from a stuck one, also in the middle of a request.
 */
export function countStorageCalls(into: Int32Array): void {
  count = into
}

/**
 * A plain increment is exact with one writer, and an atomic one slows block reads by about 2%. The
 * page still sees it in time: a storage call could run any code as far as the compiler knows, so
 * the write is done before the next call starts or this Worker waits for an answer.
 */
function callSettled(): void {
  if (count) count[0]!++
}

/** Await one storage call and count it, whether it succeeds or fails. */
export async function settled<T>(call: Promise<T>): Promise<T> {
  try {
    return await call
  } finally {
    callSettled()
  }
}

/** An open file that counts each of its calls. The I/O Worker makes one or more for every block. */
export class CountedHandle implements OpfsSyncAccessHandle {
  constructor(private readonly handle: OpfsSyncAccessHandle) {}

  read(buffer: ArrayBufferView, options?: { at?: number }): number {
    try {
      return this.handle.read(buffer, options)
    } finally {
      callSettled()
    }
  }

  write(buffer: ArrayBufferView, options?: { at?: number }): number {
    try {
      return this.handle.write(buffer, options)
    } finally {
      callSettled()
    }
  }

  truncate(newSize: number): void {
    try {
      return this.handle.truncate(newSize)
    } finally {
      callSettled()
    }
  }

  getSize(): number {
    try {
      return this.handle.getSize()
    } finally {
      callSettled()
    }
  }

  flush(): void {
    try {
      return this.handle.flush()
    } finally {
      callSettled()
    }
  }

  close(): void {
    try {
      return this.handle.close()
    } finally {
      callSettled()
    }
  }
}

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
