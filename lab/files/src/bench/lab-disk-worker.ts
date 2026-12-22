/// <reference lib="webworker" />
import { runDisk } from "../shared/disk-loop.ts"
import { holdDisk } from "../shared/disk-watch.ts"
import type { Layout } from "../shared/layout.ts"
import type { DiskFile } from "../shared/space.ts"
import { openVolume } from "../shared/volume.ts"
import { DISK_OWNER } from "./owners.ts"

export interface DiskOrder { memory: SharedArrayBuffer; at: Layout; name: string; checkpointAt?: number }
interface Openable { createSyncAccessHandle(): Promise<DiskFile> }
/** A Worker that was just stopped may hold the file a moment longer. */
async function openFile(file: FileSystemFileHandle): Promise<DiskFile> {
  const end = performance.now() + 8000
  for (;;) {
    try {
      return await (file as unknown as Openable).createSyncAccessHandle()
    } catch (error) {
      if (performance.now() > end) throw error
      await new Promise((r) => setTimeout(r, 5))
    }
  }
}
/** The one Worker that touches OPFS: opens the volume's file, mounts it, then serves commits until it is terminated. */
addEventListener("message", async (event: MessageEvent<DiskOrder>) => {
  const { memory, at, name, checkpointAt } = event.data
  try {
    await holdDisk(name)
    const root = await navigator.storage.getDirectory()
    const file = await openFile(await root.getFileHandle(name, { create: true }))
    const started = performance.now()
    const disk = openVolume(memory, at, DISK_OWNER, file)
    if (checkpointAt) disk.checkpointAt = checkpointAt
    postMessage({ ready: performance.now() - started, privateBytes: disk.places.bytes, fileBytes: file.getSize(), logBytes: disk.log.length })
    runDisk(new Int32Array(memory), at, DISK_OWNER, disk)
  } catch (error) {
    postMessage({ error: String((error as Error).stack ?? error) })
  }
})
