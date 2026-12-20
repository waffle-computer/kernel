import { DisplayService } from "../../../browser/display/service.js"
import { attachServiceAccess } from "../../../browser/display/service-readers.js"
import {
  ServiceMessageType,
  type DisplayServiceRequest,
  type ServiceBootstrap,
} from "../../../browser/display/service-protocol.js"

/** @browserEntry */
const scope = globalThis as unknown as {
  postMessage(message: unknown, transfer?: Transferable[]): void
  onmessage: ((event: MessageEvent<DisplayServiceRequest | ServiceBootstrap>) => void) | null
}
const limitParam = new URL(location.href).searchParams.get("limit")
const pixelMemoryLimit = limitParam ? Number(limitParam) : undefined
let active: DisplayService | undefined
scope.onmessage = ({ data }) => {
  if (data.type === ServiceMessageType.bootstrap) {
    active = new DisplayService((reply, transfer) => scope.postMessage(reply, transfer), {
      access: attachServiceAccess(data.readers),
      pixelMemoryLimit,
    })
    return
  }
  active?.receive(data)
}
