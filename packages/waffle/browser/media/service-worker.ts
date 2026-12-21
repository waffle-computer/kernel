import { bootstrapWorkerEntry } from "../worker/bootstrap.js"
import { attachServiceAccess } from "../display/service-readers.js"
import { MediaServiceMessageType } from "./protocol.js"
import type { MediaService, MediaServiceReply, MediaServiceRequest } from "./service.js"

/** @browserEntry */
const host = globalThis as unknown as {
  postMessage(message: unknown, transfer?: Transferable[]): void
  onmessage: ((event: MessageEvent) => void) | null
}

/** Installs the dedicated media service message handler inside a Worker scope. */
export function installMediaServiceWorker(scope: typeof host): void {
  let service: MediaService | undefined
  let loading: Promise<typeof import("./service.js")> | undefined
  const pending: MediaServiceRequest[] = []

  const dispatch = (msg: MediaServiceRequest, mod: typeof import("./service.js")): void => {
    if (msg.type === MediaServiceMessageType.BOOTSTRAP) {
      const access = attachServiceAccess(msg.readers)
      service = new mod.MediaService((reply: MediaServiceReply) => scope.postMessage(reply), {
        access,
      })
      return
    }
    service?.receive(msg)
  }

  scope.onmessage = (event: MessageEvent) => {
    const msg = event.data as MediaServiceRequest | undefined
    if (!msg || typeof msg !== "object" || !("type" in msg)) return
    if (service) {
      service.receive(msg)
      return
    }
    pending.push(msg)
    loading ??= import("./service.js")
    void loading.then((mod) => {
      const queued = pending.splice(0)
      for (const item of queued) dispatch(item, mod)
    })
  }
}

let bootstrapped = false

/** Ensures the dedicated media service Worker entry is bootstrapped exactly once. */
export function ensureMediaServiceWorker(): void {
  if (bootstrapped) return
  bootstrapped = true
  bootstrapWorkerEntry(host, async () => {
    installMediaServiceWorker(host)
  })
}

ensureMediaServiceWorker()
