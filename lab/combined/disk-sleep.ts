import type { DiskSleep } from "../files/src/shared/disk-loop.ts"
import { Head } from "../files/src/shared/layout.ts"
import { sleep } from "../files/src/shared/sleep.ts"
import type { Kernel } from "./kernel/kernel.ts"
import { Doing } from "./kernel/layout.ts"

/** The disk Worker's sleep, which the tables show. */
export const diskSleep = (w: Int32Array, kernel: Kernel): DiskSleep => (wake, limitMs) => {
  kernel.doing(Doing.Sleep)
  sleep(w, Head.DISK_WAKE, wake, limitMs)
  kernel.doing(Doing.Commit)
}
