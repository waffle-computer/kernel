import type { MemoryViewOptions } from "../core/memory-views.js"
import { missedPrivatePages } from "./fixtures/memory-private-growth.js"
import { requireWorkerSignal } from "./fixtures/process-worker-signal.js"
import { publishRequest, readPublishedPages } from "./fixtures/memory-publish.js"

/** Enough growths for the engine to optimize the import that reads the new pages. */
const GROWTHS = 2000
const PRIVATE_GROWTHS = 500

/** Growth in another thread on a real engine. Each engine has its own way to tell a thread that a
 * shared memory grew, and the views rely on it having happened when an import starts. */
export async function browserMemoryViewGrowth(): Promise<void> {
  const worker = new Worker("/process-client.js", { type: "module" })
  const request = publishRequest(GROWTHS)
  const failed = Promise.withResolvers<never>()
  worker.onerror = (event) => failed.reject(new Error(`publisher failed: ${event.message}`))
  // The page thread spins from here on, so the Worker must have loaded first.
  const ready = new Promise<MessageEvent<unknown>>((resolve) => (worker.onmessage = resolve))
  try {
    worker.postMessage(request)
    const first = await Promise.race([ready, failed.promise])
    requireWorkerSignal(first.data, "ready")
    const unreadable = await Promise.race([readPublishedPages(request), failed.promise])
    if (unreadable) throw new Error(`${unreadable} reads missed a page another thread had added`)
  } finally {
    worker.terminate()
  }
}

async function checkPrivateGrowth(
  maximum: number | undefined,
  options?: MemoryViewOptions,
): Promise<void> {
  const memory = new WebAssembly.Memory({ initial: 1, maximum })
  const missed = await missedPrivatePages(memory, PRIVATE_GROWTHS, options)
  if (!missed) return
  throw new Error(`${missed} uses missed a new page: ${JSON.stringify({ maximum, options })}`)
}

/** Growth of a private memory by its guest and inside an import, with the engine's own choice of
 * buffer and with each of the two. */
export async function browserPrivateMemoryGrowth(): Promise<void> {
  // Engines may refuse one resizable buffer to a memory without a maximum.
  for (const maximum of [undefined, 2 * PRIVATE_GROWTHS + 1]) {
    await checkPrivateGrowth(maximum)
    await checkPrivateGrowth(maximum, { resizePrivateMemory: true })
    await checkPrivateGrowth(maximum, { resizePrivateMemory: false })
  }
}
