/// <reference lib="webworker" />
import { runDisk } from "../shared/disk-loop.ts"
import { holdDisk } from "../shared/disk-watch.ts"
import type { Layout } from "../shared/layout.ts"
import { type DiskFile, openDiskFile } from "../shared/disk-file.ts"
import { openVolume } from "../shared/volume.ts"
import { DISK_OWNER } from "./owners.ts"

export interface DiskOrder { memory: SharedArrayBuffer; at: Layout; name: string; checkpointAt?: number; reportsRefusals?: boolean }
/** The same file, but the page hears which calls the browser refused and how. */
function reporting(file: DiskFile): DiskFile {
  const tried = <T>(call: string, work: () => T): T => {
    try {
      return work()
    } catch (error) {
      postMessage({ refused: `${call}: ${String(error)}` })
      throw error
    }
  }
  return {
    read: (into, options) => file.read(into, options),
    write: (from, options) => tried("write", () => file.write(from, options)),
    flush: () => tried("flush", () => file.flush()),
    getSize: () => file.getSize(),
    truncate: (size) => tried("truncate", () => file.truncate(size)),
    close: () => file.close(),
  }
}
/** The one Worker that touches OPFS: opens the volume's file, mounts it, then serves commits until it is terminated. */
addEventListener("message", async (event: MessageEvent<DiskOrder>) => {
  const { memory, at, name, checkpointAt, reportsRefusals } = event.data
  try {
    await holdDisk(name)
    const opened = await openDiskFile(name)
    const file = reportsRefusals ? reporting(opened) : opened
    const started = performance.now()
    const disk = openVolume(memory, at, DISK_OWNER, file)
    if (checkpointAt) disk.checkpointAt = checkpointAt
    postMessage({ ready: performance.now() - started, privateBytes: disk.places.bytes, fileBytes: file.getSize(), logBytes: disk.log.length })
    runDisk(new Int32Array(memory), at, DISK_OWNER, disk)
  } catch (error) {
    postMessage({ error: String((error as Error).stack ?? error) })
  }
})
