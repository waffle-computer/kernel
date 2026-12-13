import { THREAD_PRELOAD, type ThreadPreload } from "./worker/preload.js"
import type { RuntimeWorkerRequest } from "./worker.js"
import type { ObservedPreview1Bootstrap } from "./operations/protocol.js"

const context = globalThis as unknown as {
  onmessage: (
    event: MessageEvent<RuntimeWorkerRequest | ObservedPreview1Bootstrap | ThreadPreload>,
  ) => Promise<void>
}
let preload: Promise<void> | undefined
let bootstrapStarted = false
context.onmessage = async ({ data }) => {
  try {
    if ("type" in data) {
      if (data.type !== THREAD_PRELOAD) throw new Error("Unknown Preview 1 request")
      preload = import("./worker.js").then((worker) => worker.preloadThread(data.lifetime))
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
