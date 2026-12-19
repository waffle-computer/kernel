import { reportWorkerLifetime, type HoldWorkerLifetime } from "../../core/worker-exit-lock.js"
import { PipeDirection } from "../../core/slot-kind.js"
import { attachPipeEndpoint, type PipeEndpointHandle } from "../../proc/pipes.js"
import { PipeBenchmarkGate, PipeBenchmarkSignal } from "./pipe-benchmark-gate.js"

/** One process repeats the steps in order, moving `bytes` through each pipe end. */
export interface PipeBenchmarkTask {
  readonly steps: readonly PipeEndpointHandle[]
  readonly bytes: number
  readonly count: number
  readonly gate: Int32Array
}

self.onmessage = ({ data }: MessageEvent<PipeBenchmarkTask | HoldWorkerLifetime>) => {
  if ("type" in data) {
    void reportWorkerLifetime(data, (reply) => self.postMessage(reply))
    return
  }
  const { bytes, count, gate } = data
  const buffer = new Uint8Array(bytes)
  const steps = data.steps.map((handle) => {
    const end = attachPipeEndpoint(handle, { sharedDirectoryWake: true })
    return handle.mode === PipeDirection.READ
      ? (chunk: Uint8Array) => end.read([chunk])
      : (chunk: Uint8Array) => end.write([chunk])
  })
  function moveAll(step: (chunk: Uint8Array) => number): void {
    for (let at = 0; at < bytes;) {
      const moved = step(buffer.subarray(at))
      if (moved <= 0) throw new Error(`pipe benchmark stopped with ${moved}`)
      at += moved
    }
  }
  self.postMessage(PipeBenchmarkSignal.READY)
  Atomics.wait(gate, PipeBenchmarkGate.WORD, PipeBenchmarkGate.CLOSED)
  for (let index = 0; index < count; index++) for (const step of steps) moveAll(step)
  self.postMessage(PipeBenchmarkSignal.DONE)
}
