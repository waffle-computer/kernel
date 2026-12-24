/// <reference lib="webworker" />
/** Import this first in a disk Worker: a page can then stop its disk, see `playDisk`. */
import { type HeldDisk, Hold } from "./hold-disk.ts"

/** Chromium takes two seconds to end a Worker that sleeps without a break. */
const LOOK_MS = 50
let hold: Int32Array | undefined

function waitForDisk(): void {
  while (hold && Atomics.load(hold, 0) === Hold.HELD) Atomics.wait(hold, 0, Hold.HELD, LOOK_MS)
}
const disk = FileSystemSyncAccessHandle.prototype
const { write, flush } = disk
disk.write = function (this: FileSystemSyncAccessHandle, ...args: Parameters<typeof write>) {
  waitForDisk()
  return write.apply(this, args)
}
disk.flush = function (this: FileSystemSyncAccessHandle) {
  waitForDisk()
  flush.call(this)
}

addEventListener("message", (event) => {
  const { data } = event as MessageEvent<HeldDisk | object>
  if (!("heldDisk" in data)) return
  hold = new Int32Array(data.heldDisk)
  event.stopImmediatePropagation()
})
