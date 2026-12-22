import { RuntimeService, serviceWorkerSource, type WorkerSource } from "../browser/worker/source.js"
import type { GuestLauncher, Runtime } from "../runtime.js"

/** Identifies the broker's built-in Preview 1 request protocol. */
export const preview1Launch = Symbol("Preview 1 package launch")

/** What a refused launch waits for. */
export interface LaunchRoom {
  /** Settles when a retry may fit, or when the process ended and the retry will be refused. */
  readonly settled: Promise<void>
  /** Lets spare Workers start again. Call it once the launch has retried or given up. */
  release(): void
}

/** The room a refused launch waits for, by its error. */
export const launchRoom = new WeakMap<object, LaunchRoom>()

/** Refuses a launch that is worth another try once `settled` does. No spare can take this room. */
export function refuseUntil(settled: Promise<void>, reason: string): Error {
  const refusal = new Error(reason)
  launchRoom.set(refusal, { settled, release() {} })
  return refusal
}

export const preview1Workers = new WeakMap<Runtime, WorkerSource>()

/**
 * At most three retries. A first launch may wait for a sleep-capable image's reservation, then for a
 * spare it cannot take. An exec may wait for the slots it gave up, then for its relay's. Either may
 * then need the slot or the memory of an idle Worker.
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
        const room = launchRoom.get(error as object)
        if (!room) throw error
        if (!retriesLeft) {
          room.release()
          throw error
        }
        return room.settled.then(() => attempt(retriesLeft - 1)).finally(room.release)
      }
    }
    return attempt(MAX_PREVIEW1_LAUNCH_RETRIES)
  }
}
