import { bootstrapWorkerEntry } from "../worker/bootstrap.js"

/** @browserEntry */
const host = globalThis as unknown as {
  postMessage(message: unknown, transfer?: Transferable[]): void
  onmessage: ((event: MessageEvent) => void) | null
}

// WebKit can crash the whole page when it ends a Worker that has a message waiting and has never read this name.
globalThis.TypeError = TypeError
bootstrapWorkerEntry(host, async () => {
  const { installDisplayServiceWorker } = await import("./service.js")
  installDisplayServiceWorker(host)
})
