import { installDisplayServiceWorker } from "../../../browser/display/service.js"
const host = globalThis as unknown as {
  onmessage: (event: MessageEvent) => void
  postMessage(value: unknown): void
}
installDisplayServiceWorker(host)
const receive = host.onmessage
host.onmessage = (event) => {
  receive(event)
  host.postMessage({ processed: event.data.type })
}
