import { parentPort } from "node:worker_threads"

let held: SharedArrayBuffer[] = []
parentPort!.on("message", (buffers: SharedArrayBuffer[] | null) => {
  if (buffers) held = buffers
  parentPort!.postMessage(held.map((buffer) => buffer.byteLength))
})
