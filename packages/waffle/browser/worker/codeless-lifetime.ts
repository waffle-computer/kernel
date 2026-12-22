import type { LifetimeArm } from "../../core/lifetime.js"
import type { WorkerLifetimeReply } from "../../core/worker-exit-lock.js"

/** The browser's own function, taken before a guest could replace the global. */
const postMessage: (reply: WorkerLifetimeReply) => void = globalThis.postMessage

const ignoreWithdrawn = (): void => {}

/**
 * Names a Worker to the page when its code never arrived, so the page can still prove that it
 * ended. These are the steps of `holdLifetimeArm` for a Worker that has run no guest yet: take the
 * exit lock, queue on every anchor, and report the lock client once the manager has them all.
 *
 * Only the Worker's entry imports this, and this imports no code. The entry cannot ask for the
 * ordinary handshake again, because Chromium keeps a failed module failed for the Worker's life,
 * and cannot import it statically, because a bundler would move code that every chunk shares into
 * the entry.
 */
export async function identifyWithoutCode(
  arm: LifetimeArm,
  locks: LockManager = navigator.locks,
  send: (reply: WorkerLifetimeReply) => void = postMessage,
): Promise<void> {
  const forever = new Promise<never>(() => {})
  const taken = Promise.withResolvers<boolean>()
  locks
    .request(arm.exit, { ifAvailable: true }, (lock) => {
      taken.resolve(lock !== null)
      return lock ? forever : undefined
    })
    .catch(taken.reject)
  if (!(await taken.promise)) return
  for (const anchor of arm.anchors) locks.request(anchor, {}, () => forever).catch(ignoreWithdrawn)
  const { held = [], pending = [] } = await locks.query()
  const client = held.find((lock) => lock.name === arm.exit)?.clientId
  const queued = held.concat(pending).filter((lock) => lock.clientId === client)
  if (!client || !arm.anchors.every((anchor) => queued.some((lock) => lock.name === anchor))) return
  send({ type: "worker-lifetime", name: arm.exit, client })
}
