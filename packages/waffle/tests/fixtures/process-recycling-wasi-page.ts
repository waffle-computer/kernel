import type { WasiWorkerReply } from "./process-recycling-wasi-worker.js"

/** The Worker of a shared case that passed, for the next one. It ends with the page. */
let idle: Worker | undefined

function startWorker(): Worker {
  return new Worker("/process-recycling-wasi-worker.js", { type: "module" })
}

/**
 * Run one WASI case in a Worker, because its synchronous test filesystem calls `Atomics.wait`,
 * which browsers allow only off the page thread. A `shared` case may use the Worker of the last
 * shared one. A Worker whose case failed or still runs is never used again.
 */
export async function runInWasiWorker(label: string, shared: boolean): Promise<void> {
  const worker = (shared ? idle : undefined) ?? startWorker()
  if (worker === idle) idle = undefined
  let passed = false
  try {
    const reply = new Promise<WasiWorkerReply>((resolve, reject) => {
      worker.onmessage = ({ data }: MessageEvent<WasiWorkerReply>) => resolve(data)
      worker.onerror = (event) => reject(new Error(event.message || `${label}: WASI Worker failed`))
    })
    worker.postMessage({ label })
    const result = await reply
    if (!result.ok) throw new Error(`${label}: ${result.error}`)
    passed = true
  } finally {
    if (passed && shared) idle = worker
    else worker.terminate()
  }
}
