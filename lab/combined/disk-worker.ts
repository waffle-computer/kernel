/// <reference lib="webworker" />
/** The one Worker that touches OPFS. It mounts the volume, then saves changes and brings pages in for everybody. */
import { VolumeFile } from "../files/src/shared/disk-file.ts"
import { runDisk } from "../files/src/shared/disk-loop.ts"
import { holdLife, holdVolume } from "../files/src/shared/disk-watch.ts"
import type { Layout } from "../files/src/shared/layout.ts"
import { openVolume } from "../files/src/shared/volume.ts"
import { isTaken } from "../files/src/shared/web-locks.ts"
import { diskSleep } from "./disk-sleep.ts"
import { type BellOf, Kernel } from "./kernel/kernel.ts"
import { DISK_OWNER } from "./kernel/layout.ts"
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
  /** A random text. This Worker holds the Web Lock of that name as long as it lives, and the page waits for it. */
  readonly life: string
  readonly checkpointAt?: number
  /** Pages of volumes in memory that this Worker keeps when the cache has no room. */
  readonly places: number
  readonly bell?: BellOf | undefined
}

/** To the page. */
export type FromDisk = { readonly ready: number } | { readonly error: string } | { readonly otherLocks: true }
const post = (message: FromDisk): void => postMessage(message)

addEventListener("message", async ({ data }: MessageEvent<DiskSetup>) => {
  const { at, name, life, pageLock, checkpointAt, places } = data
  let kernel: Kernel | undefined
  try {
    if (!(await isTaken(navigator.locks, pageLock))) return post({ otherLocks: true })
    const shared = bufferOf(data.memory)
    const tables = new Kernel(data.memory, at, DISK_OWNER, data.bell)
    kernel = tables
    await holdLife(life)
    // The root from before the wait for the lock: a clear meanwhile has made it another one.
    const root = await VolumeFile.root()
    let giveBack = await holdVolume(name)
    const file = await VolumeFile.open(name, root)
    const started = performance.now()
    const disk = openVolume(shared, at, STORE_OWNER, file, places)
    if (checkpointAt) disk.checkpointAt = checkpointAt
    disk.onAnswered = () => tables.wakeDiskWaiters()
    disk.lock.onDropped = tables.mutex.onDropped
    post({ ready: performance.now() - started })
    const w = new Int32Array(shared, at.base * Int32Array.BYTES_PER_ELEMENT)
    await runDisk({
      w, at, owner: STORE_OWNER, disk, file,
      sleep: diskSleep(w, tables),
      takeLock: async () => void (giveBack = await holdVolume(name)),
      giveLockBack: () => giveBack(),
    })
  } catch (error) {
    kernel?.wakeDiskWaiters()
    post({ error: String((error as Error).stack ?? error) })
  }
})
