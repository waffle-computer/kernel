/** A page that tries the kernel's core without a system, see `core-worker.ts`. */
import type { CoreAnswer, CoreRequest } from "./core-worker.ts"

/** Each request has a Worker of its own, because engines keep the memories of one until it ends. */
async function tryCore(request: CoreRequest): Promise<CoreAnswer> {
  const worker = new Worker("/core-worker.js", { type: "module" })
  const answer = new Promise<CoreAnswer>((resolve, reject) => {
    worker.onmessage = ({ data }: MessageEvent<CoreAnswer>) => resolve(data)
    worker.onerror = ({ message }) => reject(new Error(message))
    worker.postMessage(request)
  })
  return answer.finally(() => worker.terminate())
}
Object.assign(globalThis, { tryCore })
