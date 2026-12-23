/// <reference lib="webworker" />
/**
 * The one Worker that touches OPFS. It mounts the volume, then saves changes and brings pages in for everybody. Without a
 * volume it only keeps pages for which the shared memory has no room.
 */
import "../core-install.ts"
import { VolumeFile } from "../../store/disk/disk-file.ts"
import { lostSince } from "../../store/disk/disk-hold.ts"
import { holdLife, holdVolume } from "../../store/disk/disk-watch.ts"
import { Kernel, DISK_OWNER, MemoryPlaces } from "../core.ts"
import { openVolume } from "../../store/disk/volume.ts"
import { isTaken } from "../../store/disk/web-locks.ts"
import type { DiskSetup, FromDisk, MemorySetup } from "./disk-messages.ts"
import { diskSleep, keepSaving, STORE_OWNER } from "./disk-sleep.ts"
import { MemoryKeeper } from "./memory-keeper.ts"

export type { DiskSetup, FromDisk }

const post = (message: FromDisk): void => postMessage(message)

addEventListener("message", ({ data }: MessageEvent<DiskSetup | MemorySetup>) => void serve(data))
async function serve(data: DiskSetup | MemorySetup): Promise<void> {
  const { memory, at, life, pageLock } = data
  let kernel: Kernel | undefined
  try {
    if (!(await isTaken(navigator.locks, pageLock))) return post({ otherLocks: true })
    const tables = new Kernel(memory, at, DISK_OWNER, data.bell)
    kernel = tables
    await holdLife(life)
    if (data.name === undefined) keepPages(data, tables)
    else await serveVolume(data, tables)
  } catch (error) {
    kernel?.wakeDiskWaiters()
    post({ error: String((error as Error).stack ?? error) })
  }
}
async function serveVolume(data: DiskSetup, kernel: Kernel): Promise<void> {
  const { memory, at, name, checkpointAt, places } = data
  // The root from before the wait for the lock: a clear meanwhile has made it another one.
  const root = await VolumeFile.root()
  const giveBack = await holdVolume(name)
  const file = await VolumeFile.open(name, root)
  const started = performance.now()
  const disk = openVolume(memory, at, STORE_OWNER, file, places)
  if (checkpointAt) disk.checkpointAt = checkpointAt
  disk.onAnswered = () => kernel.wakeDiskWaiters()
  disk.lock.onDropped = kernel.mutex.onDropped
  const w = new Int32Array(memory, at.base * Int32Array.BYTES_PER_ELEMENT)
  post({ ready: performance.now() - started, lostSince: lostSince(w) })
  await keepSaving({ memory, at, kernel, disk, file, name, giveBack })
}
/** Ends this Worker as soon as the page gives everything up. Chromium would need two seconds to end it in its sleep. */
function keepPages({ memory, at, places }: MemorySetup, kernel: Kernel): void {
  const w = new Int32Array(memory, at.base * Int32Array.BYTES_PER_ELEMENT)
  const keeper = new MemoryKeeper(w, at, STORE_OWNER, new MemoryPlaces(places))
  keeper.onAnswered = () => kernel.wakeDiskWaiters()
  keeper.lock.onDropped = kernel.mutex.onDropped
  post({ ready: 0, lostSince: undefined })
  keeper.run(diskSleep(w, kernel))
  close()
}
