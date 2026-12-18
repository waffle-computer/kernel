import { VfsWasiFileSystem } from "../../vfs/wasi/adapter.js"
import "../../browser/preview1-worker.js"

// A guest Worker whose blocked pipe read asks the kernel to hold its descriptor until the kernel
// refuses, which it does once the process has died. In a normal read a signal must land between
// the read's last look at the signals and its one request.

const RETRY_MS = 1
const pause = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT))
const hold = VfsWasiFileSystem.prototype.holdDescriptor

VfsWasiFileSystem.prototype.holdDescriptor = function (handle) {
  for (;;) {
    hold.call(this, handle)
    Atomics.wait(pause, 0, 0, RETRY_MS)
  }
}
