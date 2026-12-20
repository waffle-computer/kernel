import {
  IMAGE_PRELOAD,
  MAIN_PRELOAD,
  THREAD_PRELOAD,
  type ImagePreload,
  type MainPreload,
  type ThreadPreload,
} from "./worker/preload.js"
import type { RuntimeWorkerRequest } from "./worker.js"
import type { ObservedPreview1Bootstrap } from "./operations/protocol.js"

type PreloadRequest = MainPreload | ThreadPreload | ImagePreload

const context = globalThis as unknown as {
  onmessage: (
    event: MessageEvent<RuntimeWorkerRequest | ObservedPreview1Bootstrap | PreloadRequest>,
  ) => Promise<void>
}
let preload: Promise<void> | undefined
let bootstrapStarted = false

function isPreloadType(type: string): type is PreloadRequest["type"] {
  return type === MAIN_PRELOAD || type === THREAD_PRELOAD || type === IMAGE_PRELOAD
}

async function preloadWorker(request: PreloadRequest): Promise<void> {
  const worker = await import("./worker.js")
  if (request.type === MAIN_PRELOAD) return worker.preloadMain(request.lifetime)
  if (request.type === IMAGE_PRELOAD) return worker.preloadImage(request)
  return worker.preloadThread(request.lifetime)
}

context.onmessage = async ({ data }) => {
  try {
    if ("type" in data) {
      if (!isPreloadType(data.type)) throw new Error("Unknown Preview 1 request")
      const next = (preload ?? Promise.resolve()).then(() => preloadWorker(data))
      preload = next
      await next.catch((error: unknown) => {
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
