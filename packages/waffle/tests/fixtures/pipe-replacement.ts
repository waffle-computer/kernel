import { PipeEndpoint } from "../../proc/pipes.js"
import { createKernelLane, type KernelLane } from "./kernel-lane.js"
import { relayLanePreview1 } from "./relay-lane-ops.js"
import { HANG_CAP_MS, warmPipe, type RelayLanes } from "./relay-lanes.js"

// Two threads of one process whose lanes both run in the test's realm, so a test can replace a pipe
// end on one of them at an exact step of the other's call.

/**
 * A pipe the kernel has mapped. The page that serves it the map runs on this thread, so a test that
 * waits here for the kernel must have it mapped first.
 */
export async function mappedPipe(lanes: RelayLanes): Promise<ReturnType<RelayLanes["pipe"]>> {
  const pipe = lanes.pipe()
  await warmPipe(lanes, pipe.read)
  return pipe
}

/** Have `lane` adopt the pipe ends another lane puts in its table, as a program's threads do. */
export async function adoptPipes({ wake }: RelayLanes, lane: KernelLane): Promise<void> {
  const install = await lane.fs.relayedEndpoints()
  install(lane.wasi.descriptors, {
    wake,
    checkActive() {},
    interrupted: () => false,
    threaded: true,
  })
}

/** Another thread of lane A's process. */
export async function siblingLane(lanes: RelayLanes): Promise<KernelLane> {
  const client = lanes.sharedFs.connectSibling(lanes.identity)
  const lane = createKernelLane({ client, dispose() {} }, relayLanePreview1(), { sibling: true })
  await adoptPipes(lanes, lane)
  return lane
}

/** Sleep this thread, where the kernel's Worker runs on, until the kernel let go of `end`. */
export function waitUntilGone(end: PipeEndpoint): void {
  const word = new Int32Array(new SharedArrayBuffer(4))
  const deadline = Date.now() + HANG_CAP_MS
  while (end.live) {
    if (Date.now() >= deadline) throw new Error("the kernel did not release the pipe end")
    Atomics.wait(word, 0, 0, 1)
  }
}

/** The pipe end of this image that `lane` holds at `fd`. */
export const ownEnd = (lane: KernelLane, fd: number): PipeEndpoint => {
  const { resource } = lane.wasi.descriptors.get(fd)!
  if (!(resource instanceof PipeEndpoint)) throw new Error("not a pipe end of this image")
  return resource
}
