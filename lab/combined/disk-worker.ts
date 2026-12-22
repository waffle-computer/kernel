/// <reference lib="webworker" />
/** The one Worker that touches OPFS. It mounts the volume, then saves changes and brings pages in for everybody. */
import { type DiskSleep, runDisk } from "../files/src/shared/disk-loop.ts"
import { holdDisk } from "../files/src/shared/disk-watch.ts"
import { Head, type Layout } from "../files/src/shared/layout.ts"
import type { DiskFile } from "../files/src/shared/space.ts"
import { openVolume } from "../files/src/shared/volume.ts"
import { isTaken } from "../files/src/shared/web-locks.ts"
import { type BellOf, Kernel } from "./kernel/kernel.ts"
import { DISK_OWNER, Doing } from "./kernel/layout.ts"
import { bufferOf } from "./kernel/memory.ts"

const OPEN_LIMIT_MS = 8000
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
interface Openable { createSyncAccessHandle(): Promise<DiskFile> }

/** To the page. */
export type FromDisk = { readonly ready: number } | { readonly error: string } | { readonly otherLocks: true }
const post = (message: FromDisk): void => postMessage(message)

/** A Worker that was just stopped may hold the file a moment longer. */
async function openFile(file: FileSystemFileHandle): Promise<DiskFile> {
  const end = performance.now() + OPEN_LIMIT_MS
  for (;;) {
    try {
      return await (file as unknown as Openable).createSyncAccessHandle()
    } catch (error) {
      if (performance.now() > end) throw error
      await new Promise((r) => setTimeout(r, 5))
    }
  }
}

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
  if (!(await isTaken(navigator.locks, pageLock))) return post({ otherLocks: true })
  const shared = bufferOf(data.memory)
  const kernel = new Kernel(data.memory, at, DISK_OWNER, data.bell)
  try {
    // Before it opens the file: this keeps a second owner out, and tells the page when this one is gone.
    await holdDisk(name)
    const root = await navigator.storage.getDirectory()
    const file = await openFile(await root.getFileHandle(name, { create: true }))
    const started = performance.now()
    const disk = openVolume(shared, at, STORE_OWNER, file)
    if (checkpointAt) disk.checkpointAt = checkpointAt
    disk.onAnswered = () => kernel.wakeDiskWaiters()
    post({ ready: performance.now() - started })
    const w = new Int32Array(shared, at.base * Int32Array.BYTES_PER_ELEMENT)
    runDisk(w, at, STORE_OWNER, disk, sleeper(w, kernel, napMs))
  } catch (error) {
    kernel.wakeDiskWaiters()
    post({ error: String((error as Error).stack ?? error) })
  }
})
