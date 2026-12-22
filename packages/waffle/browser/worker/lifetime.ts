import { startWorkerLifetime, type WorkerLifetimeReply } from "../../core/worker-exit-lock.js"
import type { LifetimeArm } from "../../core/lifetime.js"
import { reflectApply } from "../../proc/intrinsics/core.ts"

// The page counts a program Worker as ended only if that Worker first named itself through its
// lifetime locks. The entry starts this handshake as soon as the Worker's code has loaded. A Worker
// whose code never arrives takes the same steps in `codeless-lifetime.ts`.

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
