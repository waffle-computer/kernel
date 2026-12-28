import { bootstrapWorkerEntry } from "../worker/bootstrap.js"

/** @browserEntry */
const host = globalThis as unknown as {
  postMessage(message: unknown, transfer?: Transferable[]): void
  onmessage: ((event: MessageEvent) => void) | null
}

bootstrapWorkerEntry(host, async () => {
  const { installDisplayServiceWorker } = await import("./service.js")
  installDisplayServiceWorker(host)
})
