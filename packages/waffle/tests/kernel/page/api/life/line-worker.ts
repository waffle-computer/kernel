/** A disk Worker that is in line for its volume. When the page is left, it needs a moment to leave the line. */
import { setFileState } from "../../../../../store/disk/disk-hold.ts"
import { DiskHold, FileState, Head } from "../../../core.ts"

const MOMENT_MS = 20

onmessage = ({ data: w }: MessageEvent<Int32Array>) => {
  postMessage("in line")
  Atomics.wait(w, Head.DISK_HOLD, DiskHold.KEEP)
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, MOMENT_MS)
  setFileState(w, FileState.CLOSED)
}
