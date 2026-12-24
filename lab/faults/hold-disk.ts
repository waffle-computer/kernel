/** For a page whose disk is to be too slow. */

/** What `held-disk.ts` hears first. The word is one of `Hold`. */
export interface HeldDisk {
  readonly heldDisk: SharedArrayBuffer
}
export const Hold = { FREE: 0, HELD: 1 } as const
const DISK = "/disk-worker.js"

/**
 * Disk Workers that start after this run `script`, which has `held-disk.ts` in front. Call the answer, and from then on
 * nothing that they write gets to the disk.
 */
export function playDisk(script = DISK): () => void {
  const heldDisk = new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT)
  globalThis.Worker = new Proxy(globalThis.Worker, {
    construct(target, [url, options]: [string | URL, WorkerOptions]) {
      if (!String(url).endsWith(DISK)) return new target(url, options)
      const worker = new target(script, options)
      worker.postMessage({ heldDisk } satisfies HeldDisk)
      return worker
    },
  })
  return () => void Atomics.store(new Int32Array(heldDisk), 0, Hold.HELD)
}
