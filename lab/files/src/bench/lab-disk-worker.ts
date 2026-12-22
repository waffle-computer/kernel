/// <reference lib="webworker" />
import { type OpenFile, runDisk } from "../shared/disk-loop.ts"
import { holdLife, holdVolume } from "../shared/disk-watch.ts"
import { type Layout, PAGE } from "../shared/layout.ts"
import { VolumeFile } from "../shared/disk-file.ts"
import { openVolume } from "../shared/volume.ts"
import { DISK_OWNER } from "./owners.ts"

export interface DiskOrder {
  memory: SharedArrayBuffer
  at: Layout
  name: string
  checkpointAt?: number
  /** For whoever watches over this Worker. */
  life?: string
  reportsRefusals?: boolean
  /** To show and measure what asking the browser whether the file is still the site's is worth. */
  neverAsks?: boolean
}
/** The same file, but the page hears which calls the browser refused and how. */
function reporting(file: OpenFile): OpenFile {
  const tried = <T>(call: string, work: () => T): T => {
    try {
      return work()
    } catch (error) {
      postMessage({ refused: `${call}: ${String(error)}` })
      throw error
    }
  }
  return {
    get isLost() { return file.isLost },
    read: (into, options) => file.read(into, options),
    write: (from, options) => tried("write", () => file.write(from, options)),
    flush: () => tried("flush", () => file.flush()),
    getSize: () => file.getSize(),
    truncate: (size) => tried("truncate", () => file.truncate(size)),
    close: () => file.close(),
    isCurrent: () => file.isCurrent(),
    reopen: () => file.reopen(),
  }
}
/** The one Worker that touches OPFS: opens the volume's file, mounts it, then serves commits until it is terminated. */
addEventListener("message", async (event: MessageEvent<DiskOrder>) => {
  const { memory, at, name, checkpointAt, life, reportsRefusals, neverAsks } = event.data
  try {
    if (life) await holdLife(life)
    const root = await VolumeFile.root()
    let giveLockBack = await holdVolume(name)
    const opened = await VolumeFile.open(name, root)
    if (neverAsks) opened.isCurrent = () => Promise.resolve(true)
    const file = reportsRefusals ? reporting(opened) : opened
    const started = performance.now()
    const disk = openVolume(memory, at, DISK_OWNER, file)
    if (checkpointAt) disk.checkpointAt = checkpointAt
    const ready = performance.now() - started
    postMessage({ ready, nodes: disk.index.tree.nodes, privateBytes: disk.index.tree.loaded * PAGE, fileBytes: file.getSize(), logBytes: disk.log.length })
    await runDisk({
      w: new Int32Array(memory), at, owner: DISK_OWNER, disk, file,
      takeLock: async () => void (giveLockBack = await holdVolume(name)),
      giveLockBack: () => giveLockBack(),
    })
  } catch (error) {
    postMessage({ error: String((error as Error).stack ?? error) })
  }
})
