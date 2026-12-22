import type { AllocateBytes } from "../../browser/net/loopback-socket.js"

/** Memory for a namespace's queues that can run out, as a page's does, and come back. */
export function scarceMemory() {
  let left = Number.POSITIVE_INFINITY
  const allocate: AllocateBytes = (length) => {
    if (left === 0) throw new RangeError("Array buffer allocation failed")
    left--
    return new Uint8Array(length)
  }
  return {
    allocate,
    /** Let `buffers` more allocations succeed, then fail the rest. */
    runOut(buffers = 0) {
      left = buffers
    },
    restore() {
      left = Number.POSITIVE_INFINITY
    },
  }
}
