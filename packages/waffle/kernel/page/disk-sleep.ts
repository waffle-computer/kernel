import type { DiskSleep } from "../../store/disk/disk-loop.ts"
import { Head, sleep, type Kernel, Doing } from "../core.ts"

/** The disk Worker's sleep, which the tables show. */
export const diskSleep =
  (w: Int32Array, kernel: Kernel): DiskSleep =>
  (wake, limitMs) => {
    kernel.doing(Doing.Sleep)
    sleep(w, Head.DISK_WAKE, wake, limitMs)
    kernel.doing(Doing.Commit)
  }
