import { PipeDirection } from "../../core/slot-kind.js"
import { attachPipeEndpoint, type PipeEndpointHandle } from "../../proc/pipes.js"
import { PipeBenchmarkGate } from "./pipe-benchmark-gate.js"

/** One process of `pipe-benchmark.ts`: it makes `steps` in order, `count` times, each moving
 * `bytes` through one pipe end. It reports "ready", waits for `gate`, then reports how long it
 * ran in milliseconds. */
export interface PipeBenchmarkTask {
  readonly steps: readonly PipeEndpointHandle[]
  readonly bytes: number
  readonly count: number
  readonly gate: Int32Array
}

self.onmessage = ({ data }: MessageEvent<PipeBenchmarkTask>) => {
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
  self.postMessage("ready")
  Atomics.wait(gate, PipeBenchmarkGate.WORD, PipeBenchmarkGate.CLOSED)
  const from = performance.now()
  for (let index = 0; index < count; index++) for (const step of steps) moveAll(step)
  self.postMessage(performance.now() - from)
}
