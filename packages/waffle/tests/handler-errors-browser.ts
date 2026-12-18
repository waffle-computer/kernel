import { createRuntime } from "../runtime.js"
import {
  runHandlerErrorGuests,
  type HandlerErrorGuest,
  type HandlerErrorOutcome,
} from "./fixtures/handler-error-run.js"

/**
 * @browserEntry Runs the guests whose signal handler does not return in real browser Workers, as
 * handler-errors.test.ts does in Bun, and returns each guest's outcome.
 */
export async function runHandlerErrorsBrowser(
  guests: readonly HandlerErrorGuest[],
): Promise<HandlerErrorOutcome[]> {
  const runtime = createRuntime({
    filesystem: { storage: "memory" },
    workers: {
      fs: "/fs-worker.js",
      notification: "/notification-worker.js",
      preview1: "/preview1-worker.js",
      processOwner: "/process-owner-worker.js",
    },
  })
  try {
    return await runHandlerErrorGuests(runtime, guests)
  } finally {
    await runtime.dispose()
  }
}
