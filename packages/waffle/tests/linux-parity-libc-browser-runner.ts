import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { ProcessExitKind } from "../proc/types.js"
import { engines, runIsolatedPages } from "./isolated-page-runner.js"
import type { LibcFixtureReport } from "./libc-fixture-browser.js"
import {
  compileLinuxParityFixture,
  expectedFixtureOutput,
  LINUX_PARITY_FIXTURES,
  LINUX_PARITY_TARGETS,
  RUST_PARITY_MODES,
  rustParityExpected,
  type LinuxParityFixtureName,
  type RustParityMode,
} from "./linux-parity-libc-build.ts"
import { POPEN_SHELL } from "./popen-libc-build.ts"

const THREADED_ONLY_FLAG = "--threaded-only"
const THREADS_TARGET: (typeof LINUX_PARITY_TARGETS)[number] = "wasm32-wasip1-threads"

interface BrowserFixtureEntry {
  readonly id: string
  readonly route: string
  readonly wasm: Uint8Array<ArrayBuffer>
  readonly expected: string
  readonly args: readonly string[]
  /** Where the module is installed a second time, for the shell popen starts. */
  readonly shell?: string
}

/** A built Rust parity command (tools/rust-sdk/linux-parity.test.ts) runs beside the C fixtures. */
const RUST_PARITY_WASM = process.env.WAFFLE_RUST_PARITY_WASM

function parseCliArgs(argv: readonly string[]): {
  readonly targets: readonly (typeof LINUX_PARITY_TARGETS)[number][]
  readonly browserNames: string[]
} {
  const browserNames: string[] = []
  let threadedOnly = false
  for (const arg of argv) {
    if (arg === THREADED_ONLY_FLAG) {
      threadedOnly = true
      continue
    }
    browserNames.push(arg)
  }
  return {
    targets: threadedOnly ? [THREADS_TARGET] : LINUX_PARITY_TARGETS,
    browserNames: browserNames.length > 0 ? browserNames : Object.keys(engines),
  }
}

async function loadBrowserFixtures(
  targets: readonly (typeof LINUX_PARITY_TARGETS)[number][],
): Promise<BrowserFixtureEntry[]> {
  const prebuiltDir = process.env.WAFFLE_LIBC_FIXTURES
  const entries: BrowserFixtureEntry[] = []
  for (const fixtureName of LINUX_PARITY_FIXTURES) {
    const expected = expectedFixtureOutput(fixtureName)
    for (const target of targets) {
      const wasm = await loadFixtureWasm(fixtureName, target, prebuiltDir)
      const id = `${fixtureName}-${target}`
      entries.push({ id, route: `/${id}.wasm`, wasm, expected, args: [] })
    }
  }
  return entries.concat(rustFixtures())
}

function rustFixtures(): BrowserFixtureEntry[] {
  if (!RUST_PARITY_WASM) return []
  const wasm = new Uint8Array(readFileSync(RUST_PARITY_WASM))
  const route = "/linux-parity-rust.wasm"
  return Array.from(Object.keys(RUST_PARITY_MODES) as RustParityMode[], (mode) => ({
    id: `linux-parity-rust-${mode}`,
    route,
    wasm,
    expected: rustParityExpected(mode),
    args: [mode],
    shell: POPEN_SHELL,
  }))
}

async function loadFixtureWasm(
  fixtureName: LinuxParityFixtureName,
  target: (typeof LINUX_PARITY_TARGETS)[number],
  prebuiltDir: string | undefined,
): Promise<Uint8Array<ArrayBuffer>> {
  if (prebuiltDir && target === "wasm32-wasip1") {
    return new Uint8Array(readFileSync(resolve(prebuiltDir, `${fixtureName}.wasm`)))
  }
  return compileLinuxParityFixture(fixtureName, target)
}

const cli = parseCliArgs(process.argv.slice(2))
const fixtures = await loadBrowserFixtures(cli.targets)
const routeTable = new Map(fixtures.map((entry) => [entry.route, entry.wasm]))

await runIsolatedPages({
  label: "linux-parity-libc-browser",
  scratchRoot: process.env.WASI_LIBC_SCRATCH_ROOT,
  port: 0,
  sources: {
    "/tests.js": "libc-fixture-browser.ts",
    "/fs-worker.js": "../browser/fs-worker.ts",
    "/preview1-worker.js": "../browser/preview1-worker.ts",
    "/notification-worker.js": "../browser/notification-worker.ts",
    "/process-owner-worker.js": "../browser/process-owner-worker.ts",
  },
  route(pathname, headers) {
    const wasm = routeTable.get(pathname)
    if (!wasm) return undefined
    return new Response(wasm, { headers: { ...headers, "content-type": "application/wasm" } })
  },
  names: cli.browserNames,
  parallelEngines: true,
  async evaluate(page) {
    const engine = page.context().browser()?.browserType().name() ?? "unknown"
    const results = []
    for (const fixture of fixtures) {
      const report: LibcFixtureReport = await page.evaluate(
        async ({ id, route, args, shell }) => {
          const modulePath = "/tests.js"
          const runner: typeof import("./libc-fixture-browser.js") = await import(modulePath)
          const source = new Uint8Array(await (await fetch(route)).arrayBuffer())
          return runner.runLibcFixture(id, source, args, shell ? { [shell]: source } : {})
        },
        { id: fixture.id, route: fixture.route, args: fixture.args, shell: fixture.shell },
      )
      console.log(JSON.stringify({ engine, fixture: fixture.id, exit: report.exit }))
      const exited = report.exit?.kind === ProcessExitKind.EXITED && report.exit.code === 0
      if (!exited || report.stdout !== fixture.expected || report.stderr !== "") {
        throw new Error(
          `${engine}: ${fixture.id} differs from native\nstdout:\n${report.stdout}\nstderr:\n${report.stderr}`,
        )
      }
      results.push({ fixture: fixture.id, lines: report.stdout.split("\n").length - 1 })
    }
    return { engine, results }
  },
})
