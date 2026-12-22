/// <reference lib="webworker" />
import { runDisk } from "../shared/disk-loop.ts"
import { Layout } from "../shared/layout.ts"
import type { LogFile } from "../shared/log-file.ts"
import { openVolume } from "../shared/volume.ts"

export const DISK_OWNER = 1
interface Openable { createSyncAccessHandle(): Promise<LogFile> }
/** A Worker that was just stopped may hold the file a moment longer. */
async function openFile(file: FileSystemFileHandle): Promise<LogFile> {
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
/** The one Worker that touches OPFS: opens the two log files, mounts, then serves commits until it is terminated. */
addEventListener("message", async (event: MessageEvent<{ memory: SharedArrayBuffer; at: Layout; name: string; checkpointAt?: number }>) => {
  const { memory, at, name, checkpointAt } = event.data
  try {
    const root = await navigator.storage.getDirectory()
    const files: LogFile[] = []
    for (const which of ["a", "b"]) {
      const file = await root.getFileHandle(`${name}-${which}`, { create: true })
      files.push(await openFile(file))
    }
    const started = performance.now()
    const disk = openVolume(memory, at, DISK_OWNER, files as [LogFile, LogFile])
    if (checkpointAt) disk.checkpointAt = checkpointAt
    postMessage({ ready: performance.now() - started })
    runDisk(new Int32Array(memory), disk)
  } catch (error) {
    postMessage({ error: String((error as Error).stack ?? error) })
  }
})
