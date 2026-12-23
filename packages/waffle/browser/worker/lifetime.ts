import type { LifetimeArm } from "../../core/lifetime.js"
import type { WorkerLifetimeReply } from "../../core/worker-exit-lock.js"

// Only the Worker's entry imports this module, and it imports no code. The entry names its Worker
// while the rest of the code is still on its way, so nothing here may need another request, and a
// bundler moves code that other chunks share into the entry. The steps are those of
// `holdLifetimeArm`; `tests/worker-name.test.ts` holds the two to the same answers.

/** The browser's own function, taken before a guest could replace the global. */
const sendToPage: (reply: WorkerLifetimeReply) => void = globalThis.postMessage

const ignoreWithdrawn = (): void => {}

/** Takes the exit lock, queues on every anchor, and resolves with this Worker's lock client. */
async function holdName(arm: LifetimeArm, locks: LockManager): Promise<string | undefined> {
  const taken = Promise.withResolvers<boolean>()
  const released = Promise.withResolvers<void>()
  const withdraw = new AbortController()
  let lost = false
  locks
    .request(arm.exit, { ifAvailable: true }, (lock) => {
      taken.resolve(lock !== null)
      return lock ? released.promise : undefined
    })
    .catch((error: unknown) => {
      lost = true
      taken.reject(error)
    })
  if (!(await taken.promise)) return undefined
  const { signal } = withdraw
  for (const anchor of arm.anchors)
    locks.request(anchor, { signal }, () => released.promise).catch(ignoreWithdrawn)
  const snapshot = await locks.query().catch(() => undefined)
  const { held = [], pending = [] } = snapshot ?? {}
  const client = held.find((lock) => lock.name === arm.exit)?.clientId
  const mine = held.concat(pending).filter((lock) => lock.clientId === client)
  const queued = arm.anchors.every((anchor) => mine.some((lock) => lock.name === anchor))
  if (client && queued && !lost) return client
  withdraw.abort()
  released.resolve()
  return undefined
}

/**
 * Names this Worker to the page, which can then prove that it ended. Resolves once the page has
 * its answer, with whether there is a name, and never rejects.
 */
export async function nameWorker(
  arm: LifetimeArm,
  locks: LockManager = navigator.locks,
  send: (reply: WorkerLifetimeReply) => void = sendToPage,
): Promise<boolean> {
  const client = await holdName(arm, locks).catch(() => undefined)
  send({ type: "worker-lifetime", name: arm.exit, ...(client ? { client } : {}) })
  return client !== undefined
}
