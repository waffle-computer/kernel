import type { ObservedPreview1Bootstrap } from "../../browser/operations/protocol.js"
import { THREAD_PRELOAD, type ThreadPreload } from "../../browser/worker/preload.js"
import type { RuntimeWorkerRequest } from "../../browser/worker.js"
import { isRevoked } from "../../core/filesystem-section.js"
import { VfsWasiFileSystem } from "../../vfs/wasi/adapter.js"
import "../../browser/preview1-worker.js"

// A guest Worker whose blocked pipe read asks the kernel to hold its descriptor only once the
// process has died, so the kernel refuses. In a normal read the signal must land between the read's
// last look at the signals and that request.

const POLL_MS = 1
const pause = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT))
const holdDescriptor = VfsWasiFileSystem.prototype.holdDescriptor
let filesystem: RuntimeWorkerRequest["filesystem"] | undefined

addEventListener(
  "message",
  ({ data }: MessageEvent<RuntimeWorkerRequest | ObservedPreview1Bootstrap | ThreadPreload>) => {
    const request = Array.isArray(data) ? data[0] : data
    if ("type" in request && request.type === THREAD_PRELOAD) return
    filesystem = (request as RuntimeWorkerRequest).filesystem
  },
)

VfsWasiFileSystem.prototype.holdDescriptor = function (handle) {
  while (filesystem && !isRevoked(filesystem)) Atomics.wait(pause, 0, 0, POLL_MS)
  holdDescriptor.call(this, handle)
}
