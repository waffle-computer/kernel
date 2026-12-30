/** A disk Worker that has the lock of its volume, or is in line for it. When the page is left, it needs a moment to give that up. */
import { setFileState } from "../../../../../store/disk/disk-hold.ts"
import { DiskHold, FileState, Head } from "../../../../../kernel/tables/store.ts"

const MOMENT_MS = 20

onmessage = ({ data: w }: MessageEvent<Int32Array>) => {
  postMessage("in line")
  Atomics.wait(w, Head.DISK_HOLD, DiskHold.KEEP)
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, MOMENT_MS)
  setFileState(w, FileState.CLOSED)
}
