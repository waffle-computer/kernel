import { mkdirSync } from "node:fs"
import { availableParallelism, constants } from "node:os"
import { join } from "node:path"

const defaultPackageRoot = join(import.meta.dir, "..")
const NODE_MAJOR = "26"
const MIN_DEFAULT_PARALLEL = 2
const MAX_DEFAULT_PARALLEL = 12
/**
 * How long one test of the full suite may run before it counts as hung. Bun's default of 5 s also
 * stops healthy tests: many files share each core, so a busy host can slow one test several times.
 */
export const TEST_HANG_CAP_MS = 30_000
/** `bun run test` and CI's `tooling/test-stall/reporter.ts` both pass this. For files that are run by hand see `hang-cap.ts`. */
export const TEST_HANG_CAP_FLAG = `--timeout=${TEST_HANG_CAP_MS}`

/**
 * The threads of a Bun process share their garbage collection helpers. In the pinned Bun 1.4.4, a
 * thread that goes to sleep in the middle of a collection keeps all of them, and every other
 * thread's collection waits until it wakes: oven-sh/bun#49314. With one marker, a collection does
 * its own marking and needs no helper. Remove this once the pinned Bun release has the fix.
 */
const TEST_GC_ENV = { BUN_JSC_numberOfGCMarkers: "1" } as const

/**
 * The environment of a test run, which the Bun processes its tests start inherit. `bun run test`,
 * CI's `tooling/test-stall/reporter.ts` and the libc suite use this. A value that `env` already
 * has wins.
 */
export function testProcessEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return { ...TEST_GC_ENV, ...env }
}

/**
 * Long flags accepted by pinned Bun 1.4.4 `bun test` that require a value and therefore consume
 * the next argv token when written without `=`. Optional-value flags (`--bail`, `--changed`,
 * `--config`, `--elide-lines`, `--filter`, `--inspect`, `--inspect-brk`, `--inspect-wait`,
 * `--parallel`, `--shell`) require `=` in Bun and never consume a space-separated token.
 */
const LONG_VALUE_FLAGS = new Set([
  "--conditions",
  "--console-depth",
  "--coverage-dir",
  "--coverage-reporter",
  "--cpu-prof-dir",
  "--cpu-prof-interval",
  "--cpu-prof-name",
  "--cron-period",
  "--cron-title",
  "--cwd",
  "--define",
  "--disable-warning",
  "--dns-result-order",
  "--drop",
  "--env-file",
  "--eval",
  "--extension-order",
  "--feature",
  "--fetch-preconnect",
  "--grep",
  "--heap-prof-dir",
  "--heap-prof-interval",
  "--heap-prof-name",
  "--import",
  "--install",
  "--jsx-factory",
  "--jsx-fragment",
  "--jsx-import-source",
  "--jsx-runtime",
  "--loader",
  "--main-fields",
  "--max-concurrency",
  "--max-http-header-size",
  "--origin",
  "--parallel-delay",
  "--path-ignore-patterns",
  "--port",
  "--preload",
  "--print",
  "--redirect-warnings",
  "--reporter",
  "--reporter-outfile",
  "--require",
  "--rerun-each",
  "--retry",
  "--seed",
  "--shard",
  "--stack-trace-limit",
  "--test-name-pattern",
  "--timeout",
  "--timings",
  "--title",
  "--trace-event-categories",
  "--trace-event-file-pattern",
  "--tsconfig-override",
  "--unhandled-rejections",
  "--user-agent",
  "--watch-kill-signal",
])

/** Short flags accepted by `bun test` that require a value (inline or next argv token). */
const SHORT_VALUE_FLAGS = new Set(["d", "e", "l", "p", "r", "t"])

/** Boolean short flags accepted by `bun test` that may precede another short flag in a cluster. */
const SHORT_BOOL_FLAGS = new Set(["h", "i", "u"])

function signalNumber(signal: number | NodeJS.Signals): number {
  return typeof signal === "number" ? signal : constants.signals[signal]
}

function shortFlagConsumesNext(arg: string): boolean {
  if (arg.startsWith("--") || arg.length < 2) return false
  for (let index = 1; index < arg.length; index += 1) {
    const ch = arg[index]!
    if (SHORT_BOOL_FLAGS.has(ch)) continue
    if (SHORT_VALUE_FLAGS.has(ch)) return index === arg.length - 1
    // Optional-value short flags (e.g. `-c`) consume only inline characters or `=`, never next argv.
    return false
  }
  return false
}

export interface UnitTestOptions {
  readonly packageRoot?: string
  readonly env?: NodeJS.ProcessEnv
  readonly cores?: number
}

export interface UnitTestCommand {
  readonly bunArgs: readonly string[]
  readonly timingsDir?: string
}

/** Resolves default full-suite worker count from `WAFFLE_TEST_PARALLEL` or host CPU count. */
export function defaultUnitParallelism(
  cores = availableParallelism(),
  env: NodeJS.ProcessEnv = process.env,
): number {
  const override = env.WAFFLE_TEST_PARALLEL?.trim()
  if (override !== undefined && override.length > 0) {
    if (!/^[1-9]\d*$/.test(override)) {
      throw new Error(`Invalid WAFFLE_TEST_PARALLEL: ${JSON.stringify(override)}`)
    }
    return Number(override)
  }
  return Math.min(MAX_DEFAULT_PARALLEL, Math.max(MIN_DEFAULT_PARALLEL, Math.floor(cores / 2)))
}

function scanUnitTestArgs(args: readonly string[]): { hasPositional: boolean; parallel: boolean } {
  let hasPositional = false
  let parallel = false
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!
    if (arg === "--") {
      if (index + 1 < args.length) hasPositional = true
      break
    }
    if (!arg.startsWith("-") || arg === "-") {
      hasPositional = true
      continue
    }
    if (arg.startsWith("--")) {
      if (arg === "--parallel" || arg.startsWith("--parallel=")) parallel = true
      if (!arg.includes("=") && LONG_VALUE_FLAGS.has(arg)) index += 1
      continue
    }
    if (shortFlagConsumesNext(arg)) index += 1
  }
  return { hasPositional, parallel }
}

/** Whether `args` includes any positional test path or pattern outside option values. */
export function hasPositionalArg(args: readonly string[]): boolean {
  return scanUnitTestArgs(args).hasPositional
}

/**
 * Builds the `bun test` invocation for `bun run test`.
 * - Zero arguments: full `./tests` suite with host-aware `--parallel`, a hang cap for each test and
 *   `.build/unit-test-timings.json`.
 * - Options-only arguments: scoped to `./tests` without injecting `--parallel` or `--timings`.
 * - Positional arguments: forwarded verbatim so focused runs stay untouched.
 */
export function buildUnitTestArgs(
  args: readonly string[],
  options: UnitTestOptions = {},
): UnitTestCommand {
  const root = options.packageRoot ?? defaultPackageRoot
  if (args.length === 0) {
    const parallel = defaultUnitParallelism(options.cores, options.env)
    const timingsDir = join(root, ".build")
    const timingsFile = join(timingsDir, "unit-test-timings.json")
    return {
      bunArgs: [
        "test",
        "./tests",
        `--parallel=${parallel}`,
        TEST_HANG_CAP_FLAG,
        `--timings=${timingsFile}`,
        "--update-timings",
      ],
      timingsDir,
    }
  }
  if (!hasPositionalArg(args)) {
    return { bunArgs: ["test", "./tests"].concat(args) }
  }
  return { bunArgs: ["test"].concat(args) }
}

export function parallelChildEnv(
  bunArgs: readonly string[],
  env: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv {
  // Bun 1.4.4's `--parallel` coordinator injects `FORCE_COLOR=1` into worker environments when
  // stdout is a TTY, causing ANSI escapes inside captured subprocess output (`bun pm pack`,
  // `console.error`). Setting `NO_COLOR=1` keeps interactive TTY runs identical to piped/CI runs.
  const testArgs = bunArgs[0] === "test" ? bunArgs.slice(1) : bunArgs
  const { parallel } = scanUnitTestArgs(testArgs)
  if (!parallel || env.NO_COLOR !== undefined || env.FORCE_COLOR !== undefined) return env
  return { ...env, NO_COLOR: "1" }
}

/** When Node is missing, `bun run` can put Bun itself on PATH as `node`. */
function hasNode(env: NodeJS.ProcessEnv): boolean {
  const major = 'process.versions.bun ? "" : process.versions.node.split(".")[0]'
  try {
    const result = Bun.spawnSync(["node", "-p", major], { env, timeout: TEST_HANG_CAP_MS })
    return result.success && result.stdout.toString().trim() === NODE_MAJOR
  } catch {
    return false
  }
}

/** Runs `bun test` as a transparent child in the caller's process group, forwarding signals. */
export async function runUnitTests(
  args: readonly string[],
  options: UnitTestOptions = {},
): Promise<number> {
  const root = options.packageRoot ?? defaultPackageRoot
  const env = options.env ?? process.env
  const fullSuite = args.length === 0
  if (fullSuite && !hasNode(env)) {
    console.error(
      `The full test suite needs Node.js ${NODE_MAJOR}. Run bin/setup, then bin/run bun run test.`,
    )
    return 1
  }
  const { bunArgs, timingsDir } = buildUnitTestArgs(args, { ...options, packageRoot: root, env })
  if (timingsDir !== undefined) mkdirSync(timingsDir, { recursive: true })
  const child = Bun.spawn([process.execPath].concat(bunArgs), {
    cwd: root,
    env: testProcessEnv(parallelChildEnv(bunArgs, env)),
    stdin: "inherit",
    stdout: "inherit",
    stderr: "inherit",
  })
  const forward = (signal: NodeJS.Signals): void => {
    if (child.exitCode === null && child.signalCode === null) child.kill(signal)
  }
  const onInt = (): void => forward("SIGINT")
  const onTerm = (): void => forward("SIGTERM")
  process.on("SIGINT", onInt)
  process.on("SIGTERM", onTerm)
  try {
    const exitCode = await child.exited
    const signal = child.signalCode
    if (signal !== null) return 128 + signalNumber(signal)
    if (fullSuite && !env.WAFFLE_TEST_PROGRAMS)
      console.error(
        "The kernel tests that start released programs were skipped. `bin/run bun run test` downloads the programs and runs them. If the download failed, its error is above.",
      )
    return exitCode
  } finally {
    process.removeListener("SIGINT", onInt)
    process.removeListener("SIGTERM", onTerm)
  }
}

if (import.meta.main) {
  process.exitCode = await runUnitTests(process.argv.slice(2))
}
