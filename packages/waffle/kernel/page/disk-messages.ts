/** What the page and the Worker that saves the files send each other. */
import type { BellOf, KernelLayout } from "../core.ts"

export interface DiskSetup {
  readonly memory: SharedArrayBuffer
  readonly at: KernelLayout
  /** A Web Lock that the page has. */
  readonly pageLock: string
  /** The volume, which is one file. */
  readonly name: string
  /** A random text. This Worker holds the Web Lock of that name as long as it lives, and the page waits for it. */
  readonly life: string
  readonly checkpointAt?: number
  /** Pages of volumes in memory that this Worker keeps when the cache has no room. */
  readonly places: number
  readonly bell?: BellOf | undefined
}

/** To the page. `lostSince`: commits that were saved after this time are missing, in ms since 1970. */
export type FromDisk =
  | { readonly ready: number; readonly lostSince: number | undefined }
  | { readonly error: string }
  | { readonly otherLocks: true }
