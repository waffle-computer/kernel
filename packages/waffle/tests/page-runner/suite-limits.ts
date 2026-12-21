import { expect } from "bun:test"
import type { Budgets } from "../../testing/page-runner/protocol.js"
import type { SuiteResult } from "../../testing/page-runner/suite-host.js"
import { heldClock } from "./held-clock.js"

/**
 * Hang caps for a suite over a fake driver. Nothing here waits for one, so a machine that stalls
 * the test process cannot end a case. They fit inside the unit suite's 30 s cap for one test, and
 * `expireOperation` can pass `operation` without reaching any other cap.
 */
export const hangCaps = {
  hello: 10_000,
  heartbeat: 10_000,
  case: 10_000,
  operation: 5_000,
  group: 15_000,
  run: 25_000,
} as const satisfies Budgets

/** Teardown for a case that is expected to fail and leaves work its teardown must wait out. */
export const FAILED_TEARDOWN_MS = 1_000

/** The real deadline of an operation that only its abort signal can end. */
const LIMITED_OPERATION_MS = 250

/** Moves the host's clock on by `ms` at once; time runs on from there. */
export function advanceClock(ms: number): void {
  const clock = heldClock()
  clock.step(ms)
  clock.release()
}

/** Puts the operation in progress past its deadline, wherever the test has brought it. */
export function expireOperation(): void {
  advanceClock(hangCaps.operation)
}

/**
 * Gives the next operation a short real deadline, for a wait that never reads the clock. The
 * clock stays held, so the host's own polls see no time pass, and the fake driver answers each
 * command before a timer can run. Only the wait itself can then use the deadline up.
 */
export function limitOperation(budgets: Budgets): void {
  heldClock()
  budgets.operation = LIMITED_OPERATION_MS
}

/** Checks the failures first, so a run that should have passed reports why it did not. */
export function expectPassed(result: SuiteResult): void {
  expect(result.failures).toEqual([])
  expect(result.exit).toBe(0)
}
