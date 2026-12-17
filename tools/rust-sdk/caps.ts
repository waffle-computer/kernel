import { OWNED_CLEANUP_MS } from "../../packages/waffle/scripts/owned-command.ts"

/**
 * Hang caps for the Rust SDK suites that `bun run test:rust-sdk` runs, and that CI runs in one
 * step of a job with its own timeout. Each cap only catches a hang: in CI the whole run takes six
 * to nine minutes and its slowest test about a minute.
 *
 * The caps nest. Whatever a cap covers ends, with its cleanup, before that cap fires, so the
 * innermost one reports the hang. `caps.test.ts` checks the nesting, up to the CI step and job.
 */
export const MINUTE_MS = 60_000

/** Cargo for the host tool itself: offline and normally under a second, or a cold compile. */
export const CargoCap = {
  Test: 3 * MINUTE_MS,
  Install: 3 * MINUTE_MS,
} as const

/** Rustup fetching the pinned nightly, or confirming it is current. */
export const NIGHTLY_INSTALL_CAP_MS = 5 * MINUTE_MS

/** The one Bun test process that runs every suite. */
export const SUITES_CAP_MS = 20 * MINUTE_MS

/** Finding the processes of a hung run. One that stalls here is reported by its leader alone. */
export const LIST_CAP_MS = 5000
/** The longest describing those processes may take. */
export const DESCRIBE_CAP_MS = 2000

/** After a run's cap fires, the time to list and report its processes before it is stopped. */
export const REPORT_MS = 30_000

/**
 * Each test's cap, well under the run's, so Bun names a hung test and moves on before the run is
 * stopped. A test builds a handful of Cargo projects and runs them in Waffle.
 */
export const TEST_CAP_MS = 8 * MINUTE_MS

/** A compiler query such as `rustc -Vv`. It blocks the event loop, so no other cap can stop it. */
export const PROBE_CAP_MS = MINUTE_MS
/** How such a query is capped: killed outright, since nothing could escalate a SIGTERM. */
export const PROBE = { timeout: PROBE_CAP_MS, killSignal: "SIGKILL" } as const

/**
 * What every command a test starts shares, from the test's start. It leaves time inside the
 * test's cap for one blocking query and for stopping the last command.
 */
export const TEST_COMMANDS_CAP_MS = TEST_CAP_MS - PROBE_CAP_MS - OWNED_CLEANUP_MS

/** One Cargo Waffle build or shell command that a test runs. */
export const COMMAND_CAP_MS = 5 * MINUTE_MS

/**
 * One Cargo command of a build, which for a user's project can take long. In a test, the test's
 * deadline stops it first.
 */
export const BUILD_CAP_MS = 30 * MINUTE_MS

/** The deadline for a test's commands. Take it once, when the test starts. */
export function testDeadline(): AbortSignal {
  return AbortSignal.timeout(TEST_COMMANDS_CAP_MS)
}
