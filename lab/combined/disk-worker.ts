/// <reference lib="webworker" />
/** The one Worker that touches OPFS. It mounts the volume, then saves changes and brings pages in for everybody. */
import { openDiskFile } from "../files/src/shared/disk-file.ts"
import { type DiskSleep, runDisk } from "../files/src/shared/disk-loop.ts"
import { holdDisk } from "../files/src/shared/disk-watch.ts"
import { Head, type Layout } from "../files/src/shared/layout.ts"
import { openVolume } from "../files/src/shared/volume.ts"
import { isTaken } from "../files/src/shared/web-locks.ts"
import { type BellOf, Kernel } from "./kernel/kernel.ts"
import { DISK_OWNER, Doing } from "./kernel/layout.ts"
import { bufferOf } from "./kernel/memory.ts"

/** Its number in the lock. */
const STORE_OWNER = DISK_OWNER + 1

export interface DiskSetup {
  readonly memory: WebAssembly.Memory
  readonly at: Layout
  /** A Web Lock that the page has. */
  readonly pageLock: string
  /** The volume, which is one file. */
  readonly name: string
  readonly checkpointAt?: number
  /** Longest sleep without a break, or 0 for sleeping until woken. */
  readonly napMs?: number
  readonly bell?: BellOf | undefined
}

/** To the page. */
export type FromDisk = { readonly ready: number } | { readonly error: string } | { readonly otherLocks: true }
const post = (message: FromDisk): void => postMessage(message)

/** WebKit may wait for this Worker before it lets another one go on, and gets it only between two sleeps. */
function sleeper(w: Int32Array, kernel: Kernel, napMs: number): DiskSleep {
  const step = napMs || Infinity
  return (wake, limitMs) => {
    kernel.doing(Doing.Sleep)
    for (let left = limitMs; left > 0; left -= step) {
      if (Atomics.wait(w, Head.DISK_WAKE, wake, Math.min(step, left)) !== "timed-out") break
      kernel.breathe()
    }
    kernel.doing(Doing.Commit)
  }
}

addEventListener("message", async ({ data }: MessageEvent<DiskSetup>) => {
  const { at, name, pageLock, checkpointAt, napMs = 0 } = data
  let kernel: Kernel | undefined
  try {
    if (!(await isTaken(navigator.locks, pageLock))) return post({ otherLocks: true })
    const shared = bufferOf(data.memory)
    const tables = new Kernel(data.memory, at, DISK_OWNER, data.bell)
    kernel = tables
    // Before it opens the file: this keeps a second owner out, and tells the page when this one is gone.
    await holdDisk(name)
    const file = await openDiskFile(name)
    const started = performance.now()
    const disk = openVolume(shared, at, STORE_OWNER, file)
    if (checkpointAt) disk.checkpointAt = checkpointAt
    disk.onAnswered = () => tables.wakeDiskWaiters()
    disk.lock.onDropped = tables.mutex.onDropped
    post({ ready: performance.now() - started })
    const w = new Int32Array(shared, at.base * Int32Array.BYTES_PER_ELEMENT)
    runDisk(w, at, STORE_OWNER, disk, sleeper(w, tables, napMs))
  } catch (error) {
    kernel?.wakeDiskWaiters()
    post({ error: String((error as Error).stack ?? error) })
  }
})
