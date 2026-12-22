import { RuntimeService, serviceWorkerSource, type WorkerSource } from "../browser/worker/source.js"
import type { GuestLauncher, Runtime } from "../runtime.js"

/** Identifies the broker's built-in Preview 1 request protocol. */
export const preview1Launch = Symbol("Preview 1 package launch")

/** What makes room for a launch refused for memory, by its error. Settles when a retry may fit. */
export const launchRoom = new WeakMap<object, Promise<void>>()

/** Refuses a launch that is worth another try once `room` settles. */
export function refuseUntil(room: Promise<void>, reason: string): Error {
  const refusal = new Error(reason)
  launchRoom.set(refusal, room)
  return refusal
}

export const preview1Workers = new WeakMap<Runtime, WorkerSource>()

/**
 * At most three retries: one for a sleep-capable image's reservation, one for main-spare pre-clear,
 * one for idle-thread memory/slot reclaim.
 */
const MAX_PREVIEW1_LAUNCH_RETRIES = 3

export function programLauncher(runtime: Runtime): GuestLauncher {
  const source = preview1Workers.get(runtime)
  // Resolved per launch: a host whose programs all use their own adapters needs no source.
  return (context, service) => {
    const launch = () =>
      service.launchWorker(context, {
        [preview1Launch]: true,
        worker: serviceWorkerSource(RuntimeService.Preview1, source),
        request: {
          module: context.module,
          args: context.request.argv,
          env: context.request.env,
          interruptible: context.interruptible,
        },
      })
    const attempt = (retriesLeft: number): ReturnType<GuestLauncher> => {
      try {
        return launch()
      } catch (error) {
        const room = retriesLeft > 0 ? launchRoom.get(error as object) : undefined
        if (!room) throw error
        return room.then(() => attempt(retriesLeft - 1))
      }
    }
    return attempt(MAX_PREVIEW1_LAUNCH_RETRIES)
  }
}
