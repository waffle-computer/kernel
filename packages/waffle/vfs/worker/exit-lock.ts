import {
  holdWorkerExitLock,
  reportWorkerLifetime,
  WorkerLifetimeType,
  type HoldWorkerLifetime,
} from "../../core/worker-exit-lock.js"
import {
  KERNEL_EXITED,
  type KernelExitLockMessage,
  type KernelWorkerNotification,
  type KernelWorkerRequest,
} from "./protocol.js"

/** What the page asks of a kernel Worker it owns, before `init`. */
export interface HoldKernelLifetime extends HoldWorkerLifetime {
  /** `init` will mount a disk, so the kernel needs the site's storage in any case. */
  readonly mountsDisk: boolean
}

/**
 * `holdLifetime`, from a facade that owns the Worker, is answered at once: the page sends `init`
 * only after it identified the Worker on its lifetime anchors (core/lifetime.ts), whose check,
 * not the exit lock's grant, proves the exit. The rest serves caller-owned clients.
 *
 * Page-port admission for the kernel Worker's exit lock. The Worker holds the page-chosen lock
 * for its whole life, so the page's request for it is granted once the Worker's thread ends,
 * however it ended. Nothing else is admitted, not even `init`, until the lock is held, so an exit
 * during startup is reported too. A lock taken from the Worker is reported as `owner-lost`, since
 * the taker may keep it from the page's waiter. `releaseExitLock` lets a Worker the page keeps
 * alive drop that lock; every message names its lock, so a client that shares this Worker with
 * an earlier one never acts on the earlier lock. A page without Web Locks never sends
 * `holdExitLock`, and nothing waits.
 *
 * The Worker requests no lock until `noteStorage` settles. Noted after the lock, the storage could be
 * the newer one, and hide a clear.
 */
export function admitAfterExitLock(
  page: { postMessage(message: unknown): void },
  serve: (request: KernelWorkerRequest) => void,
  noteStorage: (mountsDisk: boolean) => Promise<void>,
): (event: MessageEvent) => void {
  const send = (message: KernelWorkerNotification) => page.postMessage(message)
  let waiting: KernelWorkerRequest[] | undefined
  const releases = new Map<string, () => void>()
  /** Exit locks the page asked for that wait for the storage to be noted. */
  const noting = new Set<string>()

  const admit = () => {
    const queued = waiting ?? []
    waiting = undefined
    for (const request of queued) serve(request)
  }

  const hold = async (name: string, mountsDisk: boolean) => {
    waiting ??= []
    noting.add(name)
    await noteStorage(mountsDisk)
    // The page released the lock meanwhile, and waits for no answer.
    if (!noting.delete(name)) return admit()
    const release = holdWorkerExitLock(
      name,
      (held) => {
        if (!held) releases.delete(name)
        send({ type: "exit-lock", name, held })
        admit()
      },
      () => {
        releases.delete(name)
        send({ type: "owner-lost", message: KERNEL_EXITED, exitLock: name })
      },
    )
    if (release) releases.set(name, release)
  }

  return (event: MessageEvent) => {
    const message = event.data as KernelWorkerRequest | KernelExitLockMessage | HoldKernelLifetime
    if (message.type === WorkerLifetimeType.HOLD) {
      // The reply is plain strings posted to this worker's own scope, which cannot throw.
      void noteStorage(message.mountsDisk).then(() => reportWorkerLifetime(message, send))
      return
    }
    if (message.type === "holdExitLock") {
      void hold(message.name, message.mountsDisk)
      return
    }
    if (message.type === "releaseExitLock") {
      if (noting.delete(message.name)) return
      releases.get(message.name)?.()
      releases.delete(message.name)
      return
    }
    if (waiting) {
      waiting.push(message)
      return
    }
    serve(message)
  }
}
