import { startWorkerLifetime, type WorkerLifetimeReply } from "../../core/worker-exit-lock.js"
import type { LifetimeArm } from "../../core/lifetime.js"
import { reflectApply } from "../../proc/intrinsics/core.ts"

// The page counts a program Worker as ended only if that Worker first named itself through its
// lifetime locks. The entry starts this handshake beside loading the rest of the Worker's code, so
// that code can fail to arrive and the page still learns that the Worker is gone. Keep the imports
// here few: a Worker that cannot load this module cannot be proven to have ended.

/** The browser's own function, taken before a guest could replace the global. */
const postMessage = globalThis.postMessage

let handshake: Promise<void> | undefined

function sendToPage(reply: WorkerLifetimeReply): void {
  reflectApply(postMessage, globalThis, [reply])
}

/** Starts this Worker's lifetime handshake, once. Settles when the page has its answer. */
export function armLifetime(
  arm: LifetimeArm | undefined,
  send: (reply: WorkerLifetimeReply) => void = sendToPage,
): Promise<void> | undefined {
  handshake ??= startWorkerLifetime(arm, send)
  return handshake
}

/** The handshake the starting image waits for, begun here unless the entry already did. */
export function takeLifetimeReady(
  arm: LifetimeArm | undefined,
  send: (reply: WorkerLifetimeReply) => void,
): Promise<void> | undefined {
  const ready = armLifetime(arm, send)
  handshake = undefined
  return ready
}
