/** The synchronous calls made on one open OPFS file. */
export interface OpfsSyncAccessHandle {
  read(buffer: ArrayBufferView, options?: { at?: number }): number
  write(buffer: ArrayBufferView, options?: { at?: number }): number
  truncate(newSize: number): void
  getSize(): number
  flush(): void
  close(): void
}

/** The page's count for this OPFS I/O Worker's realm. Other realms call storage uncounted. */
let count: Int32Array | undefined

/**
 * Count this realm's storage calls in `into` as each one settles. While disposal waits, the page
 * reads the count to tell a slow disk from a stuck one, also in the middle of a request.
 */
export function countStorageCalls(into: Int32Array): void {
  count = into
}

function callSettled(): void {
  if (count) Atomics.add(count, 0, 1)
}

/** Await one storage call and count it, whether it succeeds or fails. */
export async function settled<T>(call: Promise<T>): Promise<T> {
  try {
    return await call
  } finally {
    callSettled()
  }
}

function settledSync<T>(call: () => T): T {
  try {
    return call()
  } finally {
    callSettled()
  }
}

/** `handle`, counting each of its calls. */
export function countedHandle(handle: OpfsSyncAccessHandle): OpfsSyncAccessHandle {
  return {
    read: (buffer, options) => settledSync(() => handle.read(buffer, options)),
    write: (buffer, options) => settledSync(() => handle.write(buffer, options)),
    truncate: (size) => settledSync(() => handle.truncate(size)),
    getSize: () => settledSync(() => handle.getSize()),
    flush: () => settledSync(() => handle.flush()),
    close: () => settledSync(() => handle.close()),
  }
}
