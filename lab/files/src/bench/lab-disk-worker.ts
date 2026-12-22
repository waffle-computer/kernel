/// <reference lib="webworker" />
import { type OpenFile, runDisk } from "../shared/disk-loop.ts"
import { holdLife, holdVolume } from "../shared/disk-watch.ts"
import { type Layout, PAGE } from "../shared/layout.ts"
import { VolumeFile } from "../shared/disk-file.ts"
import { openVolume } from "../shared/volume.ts"
import type { SharedDisk } from "../shared/disk.ts"
import { Item } from "../shared/index.ts"
import { SavedName, TYPE_SHIFT } from "../shared/records.ts"
import { FileType, ROOT_INO } from "../store.ts"
import { DISK_OWNER } from "./owners.ts"
import { summary } from "./stats.ts"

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
  /** Before anything else, read each directory from the tree when it is its turn, as a store that has not all names in memory would. */
  lazyWalk?: boolean
}
/** What it would cost to bring names and metadata in one directory at a time, instead of all of them at the mount. */
function walkLazily({ index }: SharedDisk): object {
  const { tree } = index
  // Twice: nodes that were just used stay the first time.
  for (let i = 0; i < 2; i++) tree.trim(0)
  const before = tree.loaded
  const started = performance.now()
  const took: number[] = []
  let files = 0
  const directories = [ROOT_INO]
  while (directories.length > 0) {
    const t = performance.now()
    const children: number[] = []
    const directory = directories.pop()!
    tree.scan(directory, Item.NAME, 0, (file, kind, _, words, at) => {
      if (file !== directory || kind !== Item.NAME) return false
      const child = words[at + SavedName.CHILD]!
      children.push(child)
      if (words[at + SavedName.LENGTH]! >>> TYPE_SHIFT === FileType.DIR) directories.push(child)
      return true
    })
    for (const child of children) if (!tree.find(child, Item.INODE, 0)) throw new Error(`no inode ${child}`)
    files += children.length
    took.push(performance.now() - t)
  }
  return { nodesBefore: before, nodesAfter: tree.loaded, files, directoryMs: summary(took), allMs: performance.now() - started }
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
  const { memory, at, name, checkpointAt, life, reportsRefusals, neverAsks, lazyWalk } = event.data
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
    postMessage({ ready, lazy: lazyWalk ? walkLazily(disk) : undefined, nodes: disk.index.tree.nodes, privateBytes: disk.index.tree.loaded * PAGE, fileBytes: file.getSize(), logBytes: disk.log.length })
    await runDisk({
      w: new Int32Array(memory), at, owner: DISK_OWNER, disk, file,
      takeLock: async () => void (giveLockBack = await holdVolume(name)),
      giveLockBack: () => giveLockBack(),
    })
  } catch (error) {
    postMessage({ error: String((error as Error).stack ?? error) })
  }
})
