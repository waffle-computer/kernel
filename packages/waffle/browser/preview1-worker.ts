import {
  IMAGE_PRELOAD,
  MAIN_PRELOAD,
  THREAD_PRELOAD,
  type ImagePreload,
  type MainPreload,
  type ThreadPreload,
} from "./worker/preload.js"
import { nameWorker } from "./worker/lifetime.js"
import type { RuntimeWorkerRequest } from "./worker.js"
import type { ObservedPreview1Bootstrap } from "./operations/protocol.js"

type PreloadRequest = MainPreload | ThreadPreload | ImagePreload

const context = globalThis as unknown as {
  onmessage: (
    event: MessageEvent<RuntimeWorkerRequest | ObservedPreview1Bootstrap | PreloadRequest>,
  ) => Promise<void>
}
/**
 * Whether this Worker could name itself to the page, which proves by that name that it ended. It
 * starts with the first message, beside the code: a Worker can be stopped before its code arrives.
 */
let named: Promise<boolean> | undefined
let preload: Promise<void> | undefined
let bootstrapStarted = false

function isPreloadType(type: string): type is PreloadRequest["type"] {
  return type === MAIN_PRELOAD || type === THREAD_PRELOAD || type === IMAGE_PRELOAD
}

async function preloadWorker(request: PreloadRequest): Promise<void> {
  const worker = await import("./worker.js")
  if (request.type === MAIN_PRELOAD) return
  if (request.type === IMAGE_PRELOAD) return worker.preloadImage(request)
  return worker.preloadThread()
}

context.onmessage = async ({ data }) => {
  const { lifetime } = Array.isArray(data) ? data[0] : data
  if (lifetime) named ??= nameWorker(lifetime)
  const naming = named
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
    const { bootstrapObservedPreview1, bootstrapPreview1 } = await import("./worker.js")
    // The first image takes the name. A later one in this Worker has nothing to wait for.
    named = undefined
    if (Array.isArray(data)) {
      await bootstrapObservedPreview1(data, naming)
      return
    }
    await bootstrapPreview1(data, naming)
  } catch (error) {
    // The page stops this Worker when it sees the error.
    await naming
    queueMicrotask(() => {
      throw error
    })
  }
}
