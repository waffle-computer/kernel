import {
  IMAGE_PRELOAD,
  MAIN_PRELOAD,
  THREAD_PRELOAD,
  type ImagePreload,
  type MainPreload,
  type ThreadPreload,
} from "./worker/preload.js"
import type { LifetimeArm } from "../core/lifetime.js"
import type { RuntimeWorkerRequest } from "./worker.js"
import type { ObservedPreview1Bootstrap } from "./operations/protocol.js"

type PreloadRequest = MainPreload | ThreadPreload | ImagePreload

const context = globalThis as unknown as {
  onmessage: (
    event: MessageEvent<RuntimeWorkerRequest | ObservedPreview1Bootstrap | PreloadRequest>,
  ) => Promise<void>
}
/** Settles once the page has what it needs to prove that this Worker ended. */
let identified: Promise<void> | undefined
let preload: Promise<void> | undefined
let bootstrapStarted = false

function isPreloadType(type: string): type is PreloadRequest["type"] {
  return type === MAIN_PRELOAD || type === THREAD_PRELOAD || type === IMAGE_PRELOAD
}

/**
 * Loads the Worker's code beside its lifetime handshake, never before it: code that fails to arrive
 * must not leave the page with a Worker whose end it cannot prove.
 */
async function loadWorker(lifetime: LifetimeArm | undefined) {
  const loading = import("./worker.js")
  if (!lifetime) return loading
  loading.catch(() => {})
  const { armLifetime } = await import("./worker/lifetime.js")
  identified = armLifetime(lifetime)
  return loading
}

async function preloadWorker(request: PreloadRequest): Promise<void> {
  const worker = await loadWorker(request.lifetime)
  if (request.type === MAIN_PRELOAD) return
  if (request.type === IMAGE_PRELOAD) return worker.preloadImage(request)
  return worker.preloadThread()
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
    if (Array.isArray(data)) {
      const { bootstrapObservedPreview1 } = await loadWorker(data[0].lifetime)
      await bootstrapObservedPreview1(data)
      return
    }
    const { bootstrapPreview1 } = await loadWorker(data.lifetime)
    await bootstrapPreview1(data)
  } catch (error) {
    // The page stops this Worker when it sees the error.
    await identified
    queueMicrotask(() => {
      throw error
    })
  }
}
