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

export const preview1Workers = new WeakMap<Runtime, WorkerSource>()

/** At most two retries: one for main-spare pre-clear, one for idle-thread memory/slot reclaim. */
const MAX_PREVIEW1_LAUNCH_RETRIES = 2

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
