import type { OwnerControlMessage } from "../proc/owner/service.js"
import { bootstrapWorkerEntry } from "./worker/bootstrap.js"

/**
 * The process owner: one dedicated Worker that serves every spawn as two synchronous turns.
 * The page talks to it on this Worker's own channel; every image publishes on its own lane and
 * rings the doorbell.
 */
const scope = self as unknown as {
  onmessage: ((event: MessageEvent) => void) | null
  postMessage(message: unknown): void
}

bootstrapWorkerEntry(scope, async () => {
  const { ProcessOwnerService } = await import("../proc/owner/service.js")
  const service = new ProcessOwnerService({
    restoreTransport: true,
    postMessage: (message) => scope.postMessage(message),
  })
  scope.onmessage = (event: MessageEvent) => service.handle(event.data as OwnerControlMessage)
})
