import type { PipeEndpointHandle } from "../../proc/pipes.js"

const isolated = import("./pipes-intrinsics.ts").then(({ isolatedPipes }) => isolatedPipes())

/** Read once, then stop for good right after the consuming CAS commits, before the reader
 * returns the pages it passed. The test terminates this Worker inside that window. */
self.onmessage = async ({
  data,
}: MessageEvent<{ handle: PipeEndpointHandle; gate: Int32Array }>) => {
  const { pipes, hooks } = await isolated
  const { attachPipeEndpoint, PipeErrno } = pipes
  const endpoint = attachPipeEndpoint(data.handle)
  hooks.pipePause = (point) => {
    if (point !== "read.committed") return
    self.postMessage("consumed")
    Atomics.wait(data.gate, 0, 0)
  }
  const output = new Uint8Array(65536)
  self.postMessage("ready")
  for (;;) {
    const observed = Atomics.load(endpoint.notification, 0)
    const count = endpoint.tryRead([output])
    if (count !== -PipeErrno.AGAIN) break
    Atomics.wait(endpoint.notification, 0, observed, 100)
  }
}
