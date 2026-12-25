/** All threads that this one has started and that haven't ended. Node tells of each. Bun doesn't, so there none are ever in it. */
import { subscribe } from "node:diagnostics_channel"
import type { Worker as Thread } from "node:worker_threads"

export const running = new Set<Thread>()
subscribe("worker_threads", (message) => {
  const { worker } = message as { worker: Thread }
  running.add(worker)
  worker.once("exit", () => running.delete(worker))
})
