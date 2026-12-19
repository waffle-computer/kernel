import { record } from "../../testing/page-runner/protocol.js"

/** A failed module import can be the first reply to either of these one-shot requests. */
export function requireWorkerSignal(message: unknown, expected: "ready" | "paused"): void {
  if (message === expected) return
  if (record(message) && message.type === "process-test-fatal" && record(message.error)) {
    const { name, message: detail, stack } = message.error
    if (typeof detail === "string") throw Object.assign(new Error(detail), { name, stack })
  }
  throw new Error(`Expected Worker signal ${expected}, received ${String(message)}`)
}
