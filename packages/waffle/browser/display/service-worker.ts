import { DisplayService } from "./service.js"
import { attachServiceAccess } from "./service-readers.js"
import {
  ServiceMessageType,
  type DisplayServiceRequest,
  type ServiceBootstrap,
} from "./service-protocol.js"

/** @browserEntry */
const host = globalThis as unknown as {
  postMessage(message: unknown): void
  onmessage: ((event: MessageEvent<DisplayServiceRequest | ServiceBootstrap>) => void) | null
}
let service: DisplayService | undefined
host.onmessage = ({ data }) => {
  if (data.type === ServiceMessageType.bootstrap) {
    if (service) throw new Error("Duplicate display service bootstrap")
    const access = attachServiceAccess(data.readers)
    service = new DisplayService((message) => host.postMessage(message), { access })
    return
  }
  if (!service) throw new Error("Display service request before bootstrap")
  service.receive(data)
}
