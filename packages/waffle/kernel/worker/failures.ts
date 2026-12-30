/// <reference lib="webworker" />
/** What fails in a Worker outside of any program. The page hears of an error of the Worker, and of nothing else. */
import { Condemned } from "../tables/process.ts"

export function tellFailures(): void {
  addEventListener("error", (event) => {
    // The page marked this Worker, so it touches nothing any more. Its end follows.
    if ((event as ErrorEvent).error instanceof Condemned) event.preventDefault()
  })
  // The page would wait for ever for a Worker that failed while it started.
  addEventListener("unhandledrejection", (event) => {
    event.preventDefault()
    reportError((event as PromiseRejectionEvent).reason)
  })
}
