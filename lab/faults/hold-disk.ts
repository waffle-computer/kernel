/** For a page whose disk is to be too slow, or damaged. */

/** What `held-disk.ts` hears first. The word is one of `Hold`. */
export interface HeldDisk {
  readonly heldDisk: SharedArrayBuffer
  /** Reading this byte of any file fails. */
  readonly badByte?: number
}
export const Hold = { FREE: 0, HELD: 1 } as const
const DISK = "/disk-worker.js"

interface Played extends Omit<HeldDisk, "heldDisk"> {
  /** It has `held-disk.ts` in front. */
  readonly script?: string
}
/** For disk Workers that start after this. Call the answer, and from then on nothing that they write gets to the disk. */
export function playDisk({ script = DISK, ...more }: Played = {}): () => void {
  const heldDisk = new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT)
  globalThis.Worker = new Proxy(globalThis.Worker, {
    construct(target, [url, options]: [string | URL, WorkerOptions]) {
      if (!String(url).endsWith(DISK)) return new target(url, options)
      const worker = new target(script, options)
      worker.postMessage({ heldDisk, ...more } satisfies HeldDisk)
      return worker
    },
  })
  return () => void Atomics.store(new Int32Array(heldDisk), 0, Hold.HELD)
}
