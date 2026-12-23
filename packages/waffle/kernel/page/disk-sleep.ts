/** What every disk Worker does once its volume is open. */
import type { Disk } from "../../store/disk/disk.ts"
import { type DiskSleep, runDisk } from "../../store/disk/disk-loop.ts"
import { holdVolume } from "../../store/disk/disk-watch.ts"
import type { GiveBack } from "../../store/disk/web-locks.ts"
import { DISK_OWNER, Doing, Head, type Kernel, type KernelLayout, sleep } from "../core.ts"

/** Its number in the lock of the file store. */
export const STORE_OWNER = DISK_OWNER + 1

/** The disk Worker's sleep, which the tables show. */
export const diskSleep =
  (w: Int32Array, kernel: Kernel): DiskSleep =>
  (wake, limitMs) => {
    kernel.doing(Doing.Sleep)
    sleep(w, Head.DISK_WAKE, wake, limitMs)
    kernel.doing(Doing.Commit)
  }

export interface OpenVolume {
  readonly memory: SharedArrayBuffer
  readonly at: KernelLayout
  readonly kernel: Kernel
  readonly disk: Disk
  readonly file: Parameters<typeof runDisk>[0]["file"]
  /** Its name, and what gives its lock back to other tabs. */
  readonly name: string
  readonly giveBack: GiveBack
}
/** Save what programs write until the page is gone, and let other tabs have the volume when nothing happens. */
export async function keepSaving(open: OpenVolume): Promise<void> {
  const { memory, at, kernel, disk, file, name } = open
  let { giveBack } = open
  const w = new Int32Array(memory, at.base * Int32Array.BYTES_PER_ELEMENT)
  await runDisk({
    w,
    at,
    owner: STORE_OWNER,
    disk,
    file,
    sleep: diskSleep(w, kernel),
    takeLock: async () => void (giveBack = await holdVolume(name)),
    giveLockBack: () => giveBack(),
  })
}
