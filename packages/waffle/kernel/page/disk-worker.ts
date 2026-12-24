/// <reference lib="webworker" />
/**
 * The one Worker that touches OPFS. It mounts the volume, then saves changes and brings pages in for everybody. Without a
 * volume it does the same with a file in its own memory, and nothing is saved.
 */
import "../core-install.ts"
import { VolumeFile } from "../../store/disk/disk-file.ts"
import { lostSince } from "../../store/disk/disk-hold.ts"
import { holdLife, holdVolume } from "../../store/disk/disk-watch.ts"
import { Kernel, DISK_OWNER } from "../core.ts"
import { runDisk } from "../../store/disk/disk-loop.ts"
import { FileInMemory } from "../../store/disk/memory-file.ts"
import { openInMemory, openWithRetries } from "../../store/disk/volume.ts"
import { isTaken } from "../../store/disk/web-locks.ts"
import type { DiskSetup, FromDisk, MemorySetup } from "./disk-messages.ts"
import { diskSleep, keepSaving, STORE_OWNER } from "./disk-sleep.ts"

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
    if (data.name === undefined) await serveMemory(data, tables)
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
  const disk = await openWithRetries(memory, at, STORE_OWNER, file, places)
  if (checkpointAt) disk.checkpointAt = checkpointAt
  disk.onAnswered = () => kernel.wakeDiskWaiters()
  disk.lock.onDropped = kernel.mutex.onDropped
  const w = new Int32Array(memory, at.base * Int32Array.BYTES_PER_ELEMENT)
  post({ ready: performance.now() - started, lostSince: lostSince(w) })
  await keepSaving({ memory, at, kernel, disk, file, name, giveBack })
}
/** The same with a file that is only here. */
async function serveMemory({ memory, at, places }: MemorySetup, kernel: Kernel): Promise<void> {
  const w = new Int32Array(memory, at.base * Int32Array.BYTES_PER_ELEMENT)
  const file = new FileInMemory()
  const disk = openInMemory(memory, at, STORE_OWNER, file, places)
  disk.onAnswered = () => kernel.wakeDiskWaiters()
  disk.lock.onDropped = kernel.mutex.onDropped
  post({ ready: 0, lostSince: undefined })
  // The page gives everything up, and nobody takes the file back. It ends this Worker, which must not sleep then: Chromium
  // would need two seconds for that.
  const giveLockBack = (): Promise<never> => new Promise(() => {})
  const takeLock = (): Promise<void> => Promise.resolve()
  const sleep = diskSleep(w, kernel)
  await runDisk({ w, at, owner: STORE_OWNER, disk, file, sleep, takeLock, giveLockBack })
}
