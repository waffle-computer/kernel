import type { ObservedPreview1Bootstrap } from "../../browser/operations/protocol.js"
import { THREAD_PRELOAD, type ThreadPreload } from "../../browser/worker/preload.js"
import type { RuntimeWorkerRequest } from "../../browser/worker.js"
import { LaneState, WORD_STATE } from "../../vfs/transport/lane-layout.js"
import { VfsWasiFileSystem } from "../../vfs/wasi/adapter.js"
import { REQUESTING } from "./refused-request.js"
import "../../browser/preview1-worker.js"

// A guest Worker that sends two kernel requests only once the process has died, so the kernel
// refuses them: the one by which a blocked pipe read holds its descriptor, and `fchdir`. Normally
// the signal must land between the import's last look at the signals and its request.

const POLL_MS = 1
const pause = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT))
const { holdDescriptor, fchdir } = VfsWasiFileSystem.prototype
let filesystem: RuntimeWorkerRequest["filesystem"] | undefined
let memory: RuntimeWorkerRequest["sharedMemory"]

addEventListener(
  "message",
  ({ data }: MessageEvent<RuntimeWorkerRequest | ObservedPreview1Bootstrap | ThreadPreload>) => {
    const request = Array.isArray(data) ? data[0] : data
    if ("type" in request && request.type === THREAD_PRELOAD) return
    ;({ filesystem, sharedMemory: memory } = request as RuntimeWorkerRequest)
  },
)

/**
 * Tell the test that the guest got this far, so that its signal cannot end the guest any earlier.
 * Then wait until the kernel marked this image's own lane: a request sent before would wait in it.
 */
function untilDead(): void {
  if (!filesystem || !memory) return
  Atomics.store(new Int32Array(memory.buffer), REQUESTING / Int32Array.BYTES_PER_ELEMENT, 1)
  const lane = new Int32Array(filesystem.sab)
  while (Atomics.load(lane, WORD_STATE) !== LaneState.OWNER_LOST) Atomics.wait(pause, 0, 0, POLL_MS)
}

VfsWasiFileSystem.prototype.holdDescriptor = function (handle) {
  untilDead()
  holdDescriptor.call(this, handle)
}

VfsWasiFileSystem.prototype.fchdir = function (handle) {
  untilDead()
  return fchdir.call(this, handle)
}
