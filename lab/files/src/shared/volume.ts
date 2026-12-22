import { mount, restore, SharedDisk } from "./disk.ts"
import { Head, Layout } from "./layout.ts"
import { LogFile, LogWriter } from "./log-file.ts"
import { SharedStore } from "./shared-store.ts"

/** The disk Worker's part of opening a volume: fill `memory` from the two log files, or make them new. */
export function openVolume(memory: SharedArrayBuffer, at: Layout, owner: number, files: readonly [LogFile, LogFile]): SharedDisk {
  SharedStore.format(memory, at, false)
  const saved = mount(files)
  if (saved) {
    const store = new SharedStore(memory, at, owner)
    restore(memory, at, saved.state, (parent, child, name, cookie) => store.restoreEntry(parent, child, name, cookie))
  }
  new Int32Array(memory)[Head.DURABLE] = 1
  if (saved) {
    const disk = new SharedDisk(memory, at, owner, saved.log, saved.spare, saved.generation)
    disk.base = saved.base
    return disk
  }
  return new SharedDisk(memory, at, owner, LogWriter.create(files[0], 1), files[1], 1)
}
