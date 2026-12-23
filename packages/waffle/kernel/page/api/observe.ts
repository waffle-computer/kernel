/** What a page can learn about its runtime: shared memory, errors, stages of the start, and whether the browser can do it at all. */
import type { Runtime, RuntimeOptions } from "../../../runtime.ts"
import { notBuilt } from "./not-built.ts"
import type { Page } from "./page.ts"

/** The same as in today's runtime, because it needs nothing of the kernel. It doesn't ask for JSPI yet. */
export { probeRuntimeSupport } from "../../../support.ts"

export type ObserveApi = Pick<Runtime, "sharedMemory">
/** Options that this group will read. */
export const OBSERVE_OPTIONS = ["sharedMemory", "onStartupStage"] as const

/** For errors that no call can answer with. What the page's own function throws is dropped. */
export function errorsOf({ onError = console.error }: RuntimeOptions): (error: unknown) => void {
  return (error) => {
    try {
      const answer: unknown = onError(error)
      if (answer instanceof Promise) answer.catch(() => {})
    } catch {
      // Telling it of its own error could go on for ever.
    }
  }
}
export function observeOf(_page: Page): ObserveApi {
  return {
    sharedMemory: {
      snapshot: notBuilt("sharedMemory.snapshot"),
      check: notBuilt("sharedMemory.check"),
    },
  }
}
