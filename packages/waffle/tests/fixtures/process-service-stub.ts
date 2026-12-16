import type { ProcessService } from "../../proc/abi.js"

/** A `ProcessService` with inert required members; tests override only what they exercise. */
export function makeBaseService(overrides?: Partial<ProcessService>): ProcessService {
  return {
    cwd: () => "/",
    wait: () => null,
    waitid: () => null,
    childExited: () => false,
    waitJob: () => null,
    jobEmpty: () => false,
    jobCleanupReady: () => false,
    kill: () => {},
    killJob: () => {},
    defaultSignal: () => {},
    startStatus: () => 0,
    jobOf: () => 1,
    ...overrides,
  }
}
