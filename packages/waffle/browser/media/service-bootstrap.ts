import { attachServiceAccess } from "../display/service-readers.js"
import { MediaServiceMessageType } from "./protocol.js"
import type { MediaService, MediaServiceReply, MediaServiceRequest } from "./service.js"

export interface MediaServiceWorkerScope {
  postMessage(message: unknown, transfer?: Transferable[]): void
  onmessage: ((event: MessageEvent) => void) | null
}

/** Installs the dedicated media service handler once the service module has loaded. */
export async function installMediaServiceWorker(
  scope: MediaServiceWorkerScope,
  loadService: () => Promise<typeof import("./service.js")> = () => import("./service.js"),
): Promise<void> {
  const mod = await loadService()
  let service: MediaService | undefined

  scope.onmessage = (event: MessageEvent) => {
    const msg = event.data as MediaServiceRequest | undefined
    if (!msg || typeof msg !== "object" || !("type" in msg)) return
    if (msg.type === MediaServiceMessageType.BOOTSTRAP) {
      const access = attachServiceAccess(msg.readers)
      service = new mod.MediaService((reply: MediaServiceReply) => scope.postMessage(reply), {
        access,
        bounded: msg.bounded,
      })
      return
    }
    service?.receive(msg)
  }
}
