import { join } from "node:path"
import type { Page } from "playwright"
import { ProcessExitKind } from "../proc/types.js"
import { median, Readers } from "./fixtures/pipe-benchmark-setup.js"
import type { Workload } from "./fixtures/pipe-benchmark-workloads.js"
import { engines, runIsolatedPages } from "./isolated-page-runner.js"
import type { LibcFixtureReport } from "./libc-fixture-browser.js"
import { compileWaffleC } from "./linux-parity-libc-build.js"

const NAME = "libc-pipe-handoff"

/** The guest times pipe creation through both waits, excluding compilation, runtime
 * startup and one warm-up pipeline. Each consumer checks byte order and EOF. */
async function pipeline(page: Page, runs: number) {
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
    throw new Error(`pipeline failed: ${JSON.stringify(report)}`)
  const samplesMs = lines.map((line) => {
    const [bytes, ns] = line.split(" ").map(Number)
    if (bytes !== 2 * 1024 * 1024 + 5 || !ns || ns < 0) throw new Error(`bad sample: ${line}`)
    return ns / 1e6
  })
  return { medianMs: median(samplesMs), samplesMs }
}

async function transfers(page: Page, workload: Workload) {
  return page.evaluate(
    async ({ modes, workload }) => {
      const path = "/pipe-rows.js"
      const runner: typeof import("./fixtures/pipe-benchmark-workloads.js") = await import(path)
      const rows = []
      for (const mode of modes) rows.push([mode, await runner.workerRows(mode, workload)])
      return Object.fromEntries(rows)
    },
    { modes: Object.values(Readers), workload },
  )
}

export async function browserPipes(workload: Workload, workersOnly: boolean) {
  const wasm = workersOnly
    ? undefined
    : await compileWaffleC({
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
      "/pipe-rows.js": "fixtures/pipe-benchmark-workloads.ts",
      "/pipe-worker.js": "fixtures/pipe-benchmark-worker.ts",
      "/tests.js": "libc-fixture-browser.ts",
      "/fs-worker.js": "../browser/fs-worker.ts",
      "/preview1-worker.js": "../browser/preview1-worker.ts",
      "/notification-worker.js": "../browser/notification-worker.ts",
      "/process-owner-worker.js": "../browser/process-owner-worker.ts",
    },
    route(path, headers) {
      if (!wasm || path !== `/${NAME}.wasm`) return undefined
      return new Response(wasm, { headers: { ...headers, "content-type": "application/wasm" } })
    },
    async evaluate(page, { engine }) {
      const workers = await transfers(page, workload)
      const guest = wasm && (await pipeline(page, workload.runs))
      return { engine, ...workload, ...workers, ...guest }
    },
  })
}
