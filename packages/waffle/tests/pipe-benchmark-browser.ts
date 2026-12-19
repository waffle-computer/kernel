import { join } from "node:path"
import { ProcessExitKind } from "../proc/types.js"
import { median } from "./fixtures/pipe-benchmark-setup.js"
import { engines, runIsolatedPages } from "./isolated-page-runner.js"
import type { LibcFixtureReport } from "./libc-fixture-browser.js"
import { compileWaffleC } from "./linux-parity-libc-build.js"

const NAME = "libc-pipe-handoff"

/** The guest times pipe creation through both waits, excluding compilation, runtime
 * startup and one warm-up pipeline. Each consumer checks byte order and EOF. */
export async function browserPipelines(runs: number) {
  const wasm = await compileWaffleC({
    sourcePath: join(import.meta.dir, "fixtures", `${NAME}.c`),
    target: "wasm32-wasip1",
    withSockets: false,
    outputName: `${NAME}.wasm`,
  })
  await runIsolatedPages({
    label: "pipe-benchmark",
    scratchRoot: process.env.WASI_LIBC_SCRATCH_ROOT,
    port: 0,
    names: Object.keys(engines),
    sources: {
      "/tests.js": "libc-fixture-browser.ts",
      "/fs-worker.js": "../browser/fs-worker.ts",
      "/preview1-worker.js": "../browser/preview1-worker.ts",
      "/notification-worker.js": "../browser/notification-worker.ts",
      "/process-owner-worker.js": "../browser/process-owner-worker.ts",
    },
    route(path, headers) {
      if (path !== `/${NAME}.wasm`) return undefined
      return new Response(wasm, { headers: { ...headers, "content-type": "application/wasm" } })
    },
    async evaluate(page) {
      const engine = page.context().browser()?.browserType().name()
      const report: LibcFixtureReport = await page.evaluate(
        async ({ name, runs }) => {
          const path = "/tests.js"
          const runner: typeof import("./libc-fixture-browser.js") = await import(path)
          const source = new Uint8Array(await (await fetch(`/${name}.wasm`)).arrayBuffer())
          const args = ["benchmark", String(runs), "/produce", "/consume"]
          return runner.runLibcFixture(name, source, args, {
            "/produce": source,
            "/consume": source,
          })
        },
        { name: NAME, runs },
      )
      const lines = report.stdout.trim().split("\n")
      if (
        report.exit?.kind !== ProcessExitKind.EXITED ||
        report.exit.code !== 0 ||
        report.stderr ||
        lines.length !== runs
      )
        throw new Error(`${engine} pipeline failed: ${JSON.stringify(report)}`)
      const samplesMs = lines.map((line) => {
        const [bytes, ns] = line.split(" ").map(Number)
        if (bytes !== 2 * 1024 * 1024 + 5 || !ns || ns < 0) throw new Error(`bad sample: ${line}`)
        return ns / 1e6
      })
      const result = { engine, medianMs: median(samplesMs), samplesMs }
      console.log(JSON.stringify(result))
      return result
    },
  })
}
