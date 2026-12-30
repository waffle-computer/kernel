/**
 * Both `bunfig.toml` load this before the tests, so that a test may also take as long as in the full suite when files are run by hand.
 * After each file Bun goes back to the limit of its command line, 5 s without a `--timeout`. So this sets the cap again for each file
 * that Bun is about to load. A `--timeout` on the command line, and a limit that a file or a test sets itself, still win.
 */
import { plugin } from "bun"
import { setDefaultTimeout } from "bun:test"
import { readFileSync } from "node:fs"
import { TEST_HANG_CAP_MS } from "./test-unit.ts"

/** With `--parallel` each process gets the limit as a flag, also when nobody has given one. This is Bun's own. */
const BUN_DEFAULT_MS = 5000

/** Bun tells programs of their own arguments only. */
function commandLine(): string[] {
  if (process.platform === "linux") return readFileSync("/proc/self/cmdline", "utf8").split("\0")
  const { stdout } = Bun.spawnSync(["ps", "-ww", "-o", "args=", "-p", String(process.pid)])
  return stdout.toString().trim().split(/\s+/)
}
function hasOwnLimit(args: readonly string[]): boolean {
  const at = args.findIndex((arg) => arg === "--timeout" || arg.startsWith("--timeout="))
  if (at < 0) return false
  return Number(args[at]!.split("=")[1] ?? args[at + 1]) !== BUN_DEFAULT_MS
}

if (!hasOwnLimit(commandLine())) {
  const cap = (): void => setDefaultTimeout(TEST_HANG_CAP_MS)
  cap()
  plugin({
    name: "hang cap",
    setup: (build) =>
      void build.onResolve({ filter: /\.test\.ts$/ }, () => {
        cap()
        return undefined
      }),
  })
}
