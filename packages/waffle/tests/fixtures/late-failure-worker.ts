import "../../browser/preview1-worker.js"
import type { RuntimeWorkerRequest } from "../../browser/worker.js"
import { LATE_FAILURE_CHANNEL, LateFailure } from "./late-failure.js"

// An embedder's Preview 1 Worker whose own JavaScript fails when the page says so. Only a Worker
// that was given a thread does.

let listening = false

function fail({ data }: MessageEvent<LateFailure>): void {
  const error = new Error(`late ${data}`)
  if (data === LateFailure.ERROR) throw error
  void Promise.reject(error)
}

addEventListener("message", ({ data }: MessageEvent) => {
  const request: Partial<RuntimeWorkerRequest> = Array.isArray(data) ? data[0] : data
  if (listening || !request.threadEntry) return
  listening = true
  new BroadcastChannel(LATE_FAILURE_CHANNEL).onmessage = fail
})
