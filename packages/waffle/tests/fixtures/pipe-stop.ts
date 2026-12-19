import { requireWorkerSignal } from "./process-worker-signal.js"
import { WorkerImage } from "../../browser/process-broker/worker-image.js"
import { ReadyWorkerPool } from "../../browser/process-broker/worker-pool.js"
import type { RuntimeWorkerRequest } from "../../browser/worker.js"
import {
  initializeBootstrapClaim,
  pipeReservationOwner,
} from "../../core/control/bootstrap-claim.ts"
import { outcomeWord } from "../../proc/outcome.js"
import type { PipeEndpoint, PipeEndpointHandle } from "../../proc/pipes.js"
import type { WorkerPipeBroker } from "../../proc/worker-pipes.js"

export interface HeldPipeRequest {
  operation: "hold"
  handle: PipeEndpointHandle
  gate: Int32Array
  point: string
  size: number
  lifetime?: RuntimeWorkerRequest["lifetime"]
}

/** Publish through the real image so the broker receives only the native exit observer's proof. */
export async function killPipeWorker(
  pipes: WorkerPipeBroker,
  endpoint: PipeEndpoint,
  paused: (imageId: number) => void,
  url: string | URL = new URL("./pipe-reuse-worker.ts", import.meta.url),
): Promise<number> {
  const claim = new Int32Array(new SharedArrayBuffer(4))
  initializeBootstrapClaim(claim)
  const owner = pipeReservationOwner(claim)
  const start = {
    pid: endpoint.pid,
    parentPid: 1,
    job: 1,
    generation: 1,
    executable: "/pipe",
    at: {},
  }
  const image = new WorkerImage(start, new BigInt64Array(1), claim, outcomeWord(), pipes)
  const pool = new ReadyWorkerPool()
  const channel = new MessageChannel()
  const gate = new Int32Array(new SharedArrayBuffer(4))
  const handle = { ...endpoint.handle(), bootstrapClaim: claim.buffer }
  const held: HeldPipeRequest = {
    operation: "hold",
    handle,
    gate,
    point: handle.mode === "write" ? "write.copied" : "read.copied",
    size: handle.capacity,
  }
  const ready = Promise.withResolvers<unknown>()
  try {
    image.construct(
      pool,
      () => new Worker(url, { type: "module" }),
      () => ({ controlAllocated() {}, stopped() {}, failed() {} }),
      undefined,
      ready.reject,
    )
    image.publish(
      { ...held, filesystem: { port: channel.port2 } } as unknown as RuntimeWorkerRequest,
      undefined,
      undefined,
      { message: ready.resolve, error: ready.reject, publicationFailed() {} },
    )
    requireWorkerSignal(await ready.promise, "paused")
    paused(owner)
    await image.terminate(true, undefined, () => {})
    if (!(await image.exitProof())) throw new Error("Missing physical exit proof")
    return owner
  } finally {
    Atomics.store(gate, 0, 1)
    Atomics.notify(gate, 0)
    if (image.acquired) await image.terminate(true, undefined, () => {})
    channel.port1.close()
    channel.port2.close()
    pool.dispose()
  }
}
