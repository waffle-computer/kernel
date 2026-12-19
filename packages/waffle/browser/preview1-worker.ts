import {
  IMAGE_PRELOAD,
  THREAD_PRELOAD,
  type ImagePreload,
  type ThreadPreload,
} from "./worker/preload.js"
import type { RuntimeWorkerRequest } from "./worker.js"
import type { ObservedPreview1Bootstrap } from "./operations/protocol.js"

const context = globalThis as unknown as {
  onmessage: (
    event: MessageEvent<
      RuntimeWorkerRequest | ObservedPreview1Bootstrap | ThreadPreload | ImagePreload
    >,
  ) => Promise<void>
}
let preload: Promise<void> | undefined
let bootstrapStarted = false

async function preloadWorker(request: ThreadPreload | ImagePreload): Promise<void> {
  const worker = await import("./worker.js")
  if (request.type === IMAGE_PRELOAD) return worker.preloadImage(request)
  return worker.preloadThread(request.lifetime)
}

context.onmessage = async ({ data }) => {
  try {
    if ("type" in data) {
      if (data.type !== THREAD_PRELOAD && data.type !== IMAGE_PRELOAD)
        throw new Error("Unknown Preview 1 request")
      preload = preloadWorker(data)
      await preload.catch((error: unknown) => {
        if (!bootstrapStarted) throw error
      })
      return
    }
    bootstrapStarted = true
    if (preload) await preload.catch(() => {})
    const implementation = await import("./worker.js")
    if (Array.isArray(data)) {
      await implementation.bootstrapObservedPreview1(data)
      return
    }
    await implementation.bootstrapPreview1(data)
  } catch (error) {
    queueMicrotask(() => {
      throw error
    })
  }
}
