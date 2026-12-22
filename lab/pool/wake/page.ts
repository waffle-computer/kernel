import type { WakeResult } from "./worker.ts"

;(globalThis as any).runBench = async ({ seconds = 8 }: { seconds?: number }) => {
  const shared = new SharedArrayBuffer(8)
  const run = (side: number) =>
    new Promise<WakeResult>((resolve, reject) => {
      const worker = new Worker("/worker.js", { type: "module" })
      worker.onerror = (event) => reject(new Error(event.message))
      worker.onmessage = ({ data }) => {
        worker.terminate()
        resolve(data)
      }
      worker.postMessage({ shared, side, seconds })
    })
  return { seconds, sides: await Promise.all([run(0), run(1)]) }
}
