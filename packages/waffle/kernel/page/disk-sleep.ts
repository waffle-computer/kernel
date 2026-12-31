/** What every disk Worker does once its volume is open. */
import type { SharedDisk } from "../../store/disk/disk.ts"
import { type DiskSleep, type OpenFile, runDisk } from "../../store/disk/disk-loop.ts"
import type { GiveBack } from "../../store/disk/web-locks.ts"
import { DISK_OWNER, Doing } from "../tables/layout.ts"
import { Head } from "../tables/store.ts"
import type { TableOwner } from "../core/host/table-owner.ts"
import type { KernelLayout } from "../tables/memory.ts"
import type { RustCore } from "../core/core.ts"
import { sleep } from "../tables/sleep.ts"
import { workerBuffers } from "../shared-memory/delivery/worker.ts"
import { DiskSweep } from "../shared-memory/sweep/disk.ts"

/** Its number in the lock of the file store. */
export const STORE_OWNER = DISK_OWNER + 1

/** The disk Worker's sleep, which the tables show. */
export const diskSleep =
  (w: Int32Array, kernel: TableOwner): DiskSleep =>
  (wake, limitMs) => {
    kernel.doing(Doing.Sleep)
    sleep(w, Head.DISK_WAKE, wake, limitMs)
    kernel.doing(Doing.Commit)
  }

export interface OpenVolume {
  readonly memory: SharedArrayBuffer
  readonly at: KernelLayout
  readonly kernel: TableOwner
  /** With it programs can map files. The page's messages for it have to be heard already. */
  readonly core: RustCore | undefined
  readonly disk: SharedDisk
  readonly file: OpenFile
  /** Gives its lock back to other tabs, and gets it again. */
  readonly giveBack: GiveBack
  readonly take: (signal: AbortSignal) => Promise<GiveBack>
}
/** Save what programs write until the page is gone, and let other tabs have the volume when nothing happens. */
export async function keepSaving(open: OpenVolume): Promise<void> {
  const { memory, at, kernel, core, disk, file, take } = open
  let { giveBack } = open
  const w = new Int32Array(memory, at.base * Int32Array.BYTES_PER_ELEMENT)
  await runDisk({
    w,
    at,
    owner: STORE_OWNER,
    disk,
    file,
    sleep: diskSleep(w, kernel),
    mail: core && workerBuffers(core),
    mapped: core && new DiskSweep(core, disk.loader),
    takeLock: async (signal) => void (giveBack = await take(signal)),
    giveLockBack: () => giveBack(),
  })
}
