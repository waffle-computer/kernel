/** A page that compares the two versions of the core, see `../compare/cases.ts`. */
import type { CompareAnswer } from "./compare-worker.ts"

/** Each case has a Worker of its own, because engines keep the memories of one until it ends. */
async function compare(name: string): Promise<CompareAnswer> {
  const worker = new Worker("/compare-worker.js", { type: "module" })
  const answer = new Promise<CompareAnswer>((resolve, reject) => {
    worker.onmessage = ({ data }: MessageEvent<CompareAnswer>) => resolve(data)
    worker.onerror = ({ message }) => reject(new Error(message))
    worker.postMessage(name)
  })
  return answer.finally(() => worker.terminate())
}
Object.assign(globalThis, { compare })
