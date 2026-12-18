import { publishPages, type PublishRequest } from "./memory-publish.ts"

declare const self: Worker

self.onmessage = (event: MessageEvent<PublishRequest>) => {
  self.postMessage("ready")
  publishPages(event.data)
}
