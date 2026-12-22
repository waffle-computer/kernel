/// <reference lib="webworker" />
import { runDisk } from "../shared/disk-loop.ts"
import { Layout } from "../shared/layout.ts"
import type { LogFile } from "../shared/log-file.ts"
import { openVolume } from "../shared/volume.ts"

export const DISK_OWNER = 1
/** The one Worker that touches OPFS: opens the two log files, mounts, then serves commits until it is terminated. */
addEventListener("message", async (event: MessageEvent<{ memory: SharedArrayBuffer; at: Layout; name: string }>) => {
  const { memory, at, name } = event.data
  try {
    const root = await navigator.storage.getDirectory()
    const files: LogFile[] = []
    for (const which of ["a", "b"]) {
      const file = await root.getFileHandle(`${name}-${which}`, { create: true })
      files.push(await (file as unknown as { createSyncAccessHandle(): Promise<LogFile> }).createSyncAccessHandle())
    }
    const started = performance.now()
    const disk = openVolume(memory, at, DISK_OWNER, files as [LogFile, LogFile])
    postMessage({ ready: performance.now() - started })
    runDisk(new Int32Array(memory), disk)
  } catch (error) {
    postMessage({ error: String((error as Error).stack ?? error) })
  }
})
