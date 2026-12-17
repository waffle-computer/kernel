/**
 * Hang caps for the Rust SDK suites that `bun run test:rust-sdk` runs, and that CI runs in one
 * step of a job with its own timeout. Each cap only catches a hang: in CI the whole run takes six
 * to nine minutes and its slowest test about a minute. Every cap fires well inside the job's
 * timeout, so a hang ends the step with its log instead of losing the job.
 */
const MINUTE_MS = 60_000

/** Cargo for the host tool itself: offline and normally under a second, or a cold compile. */
export const CargoCap = {
  Test: 3 * MINUTE_MS,
  Install: 3 * MINUTE_MS,
} as const

/** Rustup fetching the pinned nightly, or confirming it is current. */
export const NIGHTLY_INSTALL_CAP_MS = 5 * MINUTE_MS

/** One Cargo Waffle build or shell command that a test runs, under the test's own cap. */
export const COMMAND_CAP_MS = 5 * MINUTE_MS

/** The one Bun test process that runs every suite. */
export const SUITES_CAP_MS = 20 * MINUTE_MS

/**
 * Each test's cap, well under the run's, so Bun names a hung test and moves on before the run is
 * stopped. A test builds a handful of Cargo projects and runs them in Waffle.
 */
export const TEST_CAP_MS = 8 * MINUTE_MS
