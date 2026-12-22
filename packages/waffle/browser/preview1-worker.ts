import {
  IMAGE_PRELOAD,
  MAIN_PRELOAD,
  THREAD_PRELOAD,
  type ImagePreload,
  type MainPreload,
  type ThreadPreload,
} from "./worker/preload.js"
import { identifyWithoutCode } from "./worker/codeless-lifetime.js"
import type { LifetimeArm } from "../core/lifetime.js"
import type { WorkerLifetimeReply } from "../core/worker-exit-lock.js"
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

const reply = (message: WorkerLifetimeReply): void => globalThis.postMessage(message)

function isPreloadType(type: string): type is PreloadRequest["type"] {
  return type === MAIN_PRELOAD || type === THREAD_PRELOAD || type === IMAGE_PRELOAD
}

/**
 * Loads the Worker's code and starts its lifetime handshake. The page needs that handshake from a
 * Worker whose code never arrived too, or it could never prove that the Worker ended.
 */
async function loadWorker(lifetime: LifetimeArm | undefined) {
  try {
    const worker = await import("./worker.js")
    identified = worker.armLifetime(lifetime) ?? identified
    return worker
  } catch (error) {
    if (lifetime) await identifyWithoutCode(lifetime, navigator.locks, reply).catch(() => {})
    throw error
  }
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
