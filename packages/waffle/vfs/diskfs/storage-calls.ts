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
  /** The Worker received the buffer, or may have: its charge waits for proof of the exit. */
  posted(): void
  /** No Worker can use the buffer: its Worker exited, or certainly never received it. */
  release(): void
  /** The Worker's exit can never be proven. */
  unproven(): void
}

/** Makes the count for one Worker about to be created. */
export interface StorageCallCounter {
  add(): StorageCallCount
}
