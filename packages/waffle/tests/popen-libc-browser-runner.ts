import { ProcessExitKind } from "../proc/types.js"
import { engines, runIsolatedPages } from "./isolated-page-runner.js"
import type { LibcFixtureReport } from "./libc-fixture-browser.js"
import {
  compilePopenFixture,
  expectedPopenOutput,
  POPEN_FIXTURE,
  POPEN_SHELL,
  POPEN_TARGETS,
} from "./popen-libc-build.ts"

interface BrowserFixtureEntry {
  readonly id: string
  readonly route: string
  readonly wasm: Uint8Array<ArrayBuffer>
}

const browserNames = process.argv.length > 2 ? process.argv.slice(2) : Object.keys(engines)
const expected = expectedPopenOutput()
const fixtures: BrowserFixtureEntry[] = []
for (const target of POPEN_TARGETS) {
  const id = `${POPEN_FIXTURE}-${target}`
  fixtures.push({ id, route: `/${id}.wasm`, wasm: await compilePopenFixture(target) })
}
const routeTable = new Map(fixtures.map((entry) => [entry.route, entry.wasm]))

await runIsolatedPages({
  label: "popen-libc-browser",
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
  names: browserNames,
  parallelEngines: true,
  async evaluate(page) {
    const engine = page.context().browser()?.browserType().name() ?? "unknown"
    const results = []
    for (const fixture of fixtures) {
      const report: LibcFixtureReport = await page.evaluate(
        async ({ id, route, shell }) => {
          const modulePath = "/tests.js"
          const runner: typeof import("./libc-fixture-browser.js") = await import(modulePath)
          const source = new Uint8Array(await (await fetch(route)).arrayBuffer())
          return runner.runLibcFixture(id, source, [], { [shell]: source })
        },
        { id: fixture.id, route: fixture.route, shell: POPEN_SHELL },
      )
      console.log(JSON.stringify({ engine, fixture: fixture.id, exit: report.exit }))
      const exited = report.exit?.kind === ProcessExitKind.EXITED && report.exit.code === 0
      if (!exited || report.stdout !== expected || report.stderr !== "") {
        throw new Error(
          `${engine}: ${fixture.id} differs from native\nstdout:\n${report.stdout}\nstderr:\n${report.stderr}`,
        )
      }
      results.push({ fixture: fixture.id, lines: report.stdout.split("\n").length - 1 })
    }
    return { engine, results }
  },
})
