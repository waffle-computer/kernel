import { publishRequest, readPublishedPages } from "./fixtures/memory-publish.js"

/** Enough growths for the engine to optimize the import that reads the new pages. */
const GROWTHS = 2000

/** Growth in another thread on a real engine. Each engine has its own way to tell a thread that a
 * shared memory grew, and the views rely on it having happened when an import starts. */
export async function browserMemoryViewGrowth(): Promise<void> {
  const worker = new Worker("/process-client.js", { type: "module" })
  const request = publishRequest(GROWTHS)
  const failed = Promise.withResolvers<never>()
  worker.onerror = (event) => failed.reject(new Error(`publisher failed: ${event.message}`))
  // The page thread spins from here on, so the Worker must have loaded first.
  const ready = new Promise((resolve) => (worker.onmessage = resolve))
  try {
    worker.postMessage(request)
    await Promise.race([ready, failed.promise])
    const unreadable = await Promise.race([readPublishedPages(request), failed.promise])
    if (unreadable) throw new Error(`${unreadable} reads missed a page another thread had added`)
  } finally {
    worker.terminate()
  }
}
