import { objectFreeze } from "../proc/intrinsics/core.ts"
import { holdLifetimeArm, lifetimeLocks, type LifetimeArm } from "./lifetime.js"

export const bunWorkers = typeof (globalThis as { Bun?: unknown }).Bun !== "undefined"

/** The `type` of the page-to-worker hold request and of the worker's reply naming its incarnation. */
export const WorkerLifetimeType = objectFreeze({
  HOLD: "holdLifetime",
  REPORT: "worker-lifetime",
})

export interface HoldWorkerLifetime {
  readonly type: typeof WorkerLifetimeType.HOLD
  readonly arm: LifetimeArm
}

export interface WorkerLifetimeReply {
  readonly type: typeof WorkerLifetimeType.REPORT
  readonly name: string
  readonly client?: string
  readonly denied?: boolean
}

function isLockUnavailableError(error: unknown): boolean {
  if (error instanceof DOMException) {
    return error.name === "SecurityError" || error.name === "NotAllowedError"
  }
  return error instanceof Error && error.message === "Web Locks API is unavailable"
}

/**
 * The page sends no backing until it has identified this incarnation on the anchors. Resolves once
 * the page has its answer, with whether this Worker could name itself.
 */
export function reportWorkerLifetime(
  { arm }: HoldWorkerLifetime,
  send: (reply: WorkerLifetimeReply) => void,
): Promise<boolean> {
  const answer = (client?: string, denied = false) => {
    send({
      type: WorkerLifetimeType.REPORT,
      name: arm.exit,
      ...(client ? { client } : {}),
      ...(denied ? { denied: true } : {}),
    })
    return client !== undefined
  }
  return holdLifetimeArm(arm, () => false).then(
    (client) => answer(client),
    (error: unknown) => answer(undefined, isLockUnavailableError(error)),
  )
}

/** Start holding a guest Worker's lifetime arm, returning a promise that resolves when reported. */
export function startWorkerLifetime(
  arm: LifetimeArm | undefined,
  send: (reply: WorkerLifetimeReply) => void,
): Promise<boolean> | undefined {
  if (!arm) return undefined
  const ready = reportWorkerLifetime({ type: WorkerLifetimeType.HOLD, arm }, send)
  ready.catch(() => {})
  return ready
}

/** Wait for a started lifetime handshake unless startup is cancelled first. */
export function awaitWorkerLifetime(
  ready: Promise<unknown> | undefined,
  cancelled: Promise<void>,
): Promise<unknown> | undefined {
  return ready && Promise.race([ready, cancelled])
}

/** Loss notification for caller-owned VFS clients. This lock does not prove exit. */
export function holdWorkerExitLock(
  name: string,
  answer: (held: boolean) => void,
  lost: () => void,
): (() => void) | undefined {
  const locks = lifetimeLocks()
  if (!locks) {
    answer(false)
    return
  }
  const release = Promise.withResolvers<void>()
  let held = false
  void locks
    .request(name, () => {
      held = true
      answer(true)
      return release.promise
    })
    .catch(() => {
      if (held) lost()
      else answer(false)
    })
  return release.resolve
}
