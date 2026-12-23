/** A page that compares the two versions of the core, see `../compare/cases.ts`. */
import type { CompareAnswer } from "./compare-worker.ts"

/** Its kernels wait for locks, which a page itself may not do. */
const worker = new Worker("/compare-worker.js", { type: "module" })
/** One case at a time. */
async function compare(name: string): Promise<CompareAnswer> {
  return new Promise((resolve, reject) => {
    worker.onmessage = ({ data }: MessageEvent<CompareAnswer>) => resolve(data)
    worker.onerror = ({ message }) => reject(new Error(message))
    worker.postMessage(name)
  })
}
Object.assign(globalThis, { compare })
