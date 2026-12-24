/// <reference lib="webworker" />
/** The one Worker that touches OPFS. It mounts the volume, then saves changes and brings pages in for everybody. */
import "../core-install.ts"
import { VolumeFile } from "../../store/disk/disk-file.ts"
import { lostSince } from "../../store/disk/disk-hold.ts"
import { holdLife, holdVolume } from "../../store/disk/disk-watch.ts"
import { Kernel, DISK_OWNER } from "../core.ts"
import { openWithRetries } from "../../store/disk/volume.ts"
import { isTaken } from "../../store/disk/web-locks.ts"
import type { DiskSetup, FromDisk } from "./disk-messages.ts"
import { keepSaving, STORE_OWNER } from "./disk-sleep.ts"

export type { DiskSetup, FromDisk }

const post = (message: FromDisk): void => postMessage(message)

addEventListener("message", ({ data }: MessageEvent<DiskSetup>) => void serve(data))
async function serve(data: DiskSetup): Promise<void> {
  const { memory, at, name, life, pageLock, checkpointAt, places } = data
  let kernel: Kernel | undefined
  try {
    if (!(await isTaken(navigator.locks, pageLock))) return post({ otherLocks: true })
    const tables = new Kernel(memory, at, DISK_OWNER, data.bell)
    kernel = tables
    await holdLife(life)
    // The root from before the wait for the lock: a clear meanwhile has made it another one.
    const root = await VolumeFile.root()
    const giveBack = await holdVolume(name)
    const file = await VolumeFile.open(name, root)
    const started = performance.now()
    const disk = await openWithRetries(memory, at, STORE_OWNER, file, places)
    if (checkpointAt) disk.checkpointAt = checkpointAt
    disk.onAnswered = () => tables.wakeDiskWaiters()
    disk.lock.onDropped = tables.mutex.onDropped
    const w = new Int32Array(memory, at.base * Int32Array.BYTES_PER_ELEMENT)
    post({ ready: performance.now() - started, lostSince: lostSince(w) })
    await keepSaving({ memory, at, kernel: tables, disk, file, name, giveBack })
  } catch (error) {
    kernel?.wakeDiskWaiters()
    post({ error: String((error as Error).stack ?? error) })
  }
}
