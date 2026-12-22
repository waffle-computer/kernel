/** The synchronous calls the I/O Worker makes on one open OPFS file. */
export interface OpfsSyncAccessHandle {
  read(buffer: ArrayBufferView, options?: { at?: number }): number
  write(buffer: ArrayBufferView, options?: { at?: number }): number
  truncate(newSize: number): void
  getSize(): number
  flush(): void
  close(): void
}

/** `handle`, calling `finished` after each call that returns. A call that never returns does not. */
export function reportingHandle(
  handle: OpfsSyncAccessHandle,
  finished: () => void,
): OpfsSyncAccessHandle {
  const report = <T>(result: T): T => {
    finished()
    return result
  }
  return {
    read: (buffer, options) => report(handle.read(buffer, options)),
    write: (buffer, options) => report(handle.write(buffer, options)),
    truncate: (size) => report(handle.truncate(size)),
    getSize: () => report(handle.getSize()),
    flush: () => report(handle.flush()),
    close: () => report(handle.close()),
  }
}
