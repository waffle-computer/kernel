/** Plays a disk Worker for `parking.test.ts` whose last save takes longer than a page usually waits. */
import { setFileState } from "../../../../../store/disk/disk-hold.ts"
import { DiskHold, FileState, Head } from "../../../../../kernel/tables/store.ts"

const SAVE_MS = 400

self.onmessage = ({ data: w }: MessageEvent<Int32Array>) => {
  postMessage("waits")
  // It begins when the page lets go.
  Atomics.wait(w, Head.DISK_HOLD, DiskHold.KEEP)
  Atomics.wait(w, Head.DISK_HOLD, DiskHold.LET_GO, SAVE_MS)
  setFileState(w, FileState.CLOSING)
}
