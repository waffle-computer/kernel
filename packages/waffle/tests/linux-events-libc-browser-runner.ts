import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { ProcessExitKind } from "../proc/types.js"
import { engines, runIsolatedPages } from "./isolated-page-runner.js"
import type { LibcFixtureReport } from "./libc-fixture-browser.js"
import {
  compileLinuxEventsFixture,
  expectedFixtureOutput,
  LINUX_EVENTS_FIXTURES,
  LINUX_EVENTS_TARGETS,
  type LinuxEventsFixtureName,
} from "./linux-events-libc-build.ts"

const THREADED_ONLY_FLAG = "--threaded-only"
const THREADS_TARGET: (typeof LINUX_EVENTS_TARGETS)[number] = "wasm32-wasip1-threads"

interface BrowserFixtureEntry {
  readonly id: string
  readonly route: string
  readonly wasm: Uint8Array<ArrayBuffer>
  readonly expected: string
}

function parseCliArgs(argv: readonly string[]): {
  readonly targets: readonly (typeof LINUX_EVENTS_TARGETS)[number][]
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
    targets: threadedOnly ? [THREADS_TARGET] : LINUX_EVENTS_TARGETS,
    browserNames: browserNames.length > 0 ? browserNames : Object.keys(engines),
  }
}

async function loadBrowserFixtures(
  targets: readonly (typeof LINUX_EVENTS_TARGETS)[number][],
): Promise<BrowserFixtureEntry[]> {
  const prebuiltDir = process.env.WAFFLE_LIBC_FIXTURES
  const entries: BrowserFixtureEntry[] = []
  for (const fixtureName of LINUX_EVENTS_FIXTURES) {
    const expected = expectedFixtureOutput(fixtureName)
    for (const target of targets) {
      const wasm = await loadFixtureWasm(fixtureName, target, prebuiltDir)
      const id = `${fixtureName}-${target}`
      entries.push({ id, route: `/${id}.wasm`, wasm, expected })
    }
  }
  return entries
}

async function loadFixtureWasm(
  fixtureName: LinuxEventsFixtureName,
  target: (typeof LINUX_EVENTS_TARGETS)[number],
  prebuiltDir: string | undefined,
): Promise<Uint8Array<ArrayBuffer>> {
  if (prebuiltDir && target === "wasm32-wasip1") {
    return new Uint8Array(readFileSync(resolve(prebuiltDir, `${fixtureName}.wasm`)))
  }
  return compileLinuxEventsFixture(fixtureName, target)
}

const cli = parseCliArgs(process.argv.slice(2))
const fixtures = await loadBrowserFixtures(cli.targets)
const routeTable = new Map(fixtures.map((entry) => [entry.route, entry.wasm]))

await runIsolatedPages({
  label: "linux-events-libc-browser",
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
        async ({ id, route }) => {
          const modulePath = "/tests.js"
          const runner: typeof import("./libc-fixture-browser.js") = await import(modulePath)
          const source = new Uint8Array(await (await fetch(route)).arrayBuffer())
          return runner.runLibcFixture(id, source)
        },
        { id: fixture.id, route: fixture.route },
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
