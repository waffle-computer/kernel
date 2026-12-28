import { bootstrapWorkerEntry } from "../worker/bootstrap.js"
import type { MediaServiceWorkerScope } from "./service-bootstrap.js"

/** @browserEntry */
const host = globalThis as unknown as MediaServiceWorkerScope

bootstrapWorkerEntry(host, async () => {
  const { installMediaServiceWorker } = await import("./service-bootstrap.js")
  await installMediaServiceWorker(host)
})
