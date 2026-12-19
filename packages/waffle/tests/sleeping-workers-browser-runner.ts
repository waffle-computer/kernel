import { parseArgs } from "node:util"
import { engines, runIsolatedPages } from "./isolated-page-runner.js"
import { runtimeHostRoutes } from "./runtime-host-sources.js"

// A page must not freeze while its Workers sleep: plans/browser-workarounds.md, "A sleeping Worker
// holds up garbage collection". Only some runs catch a regression because a Worker must fall
// asleep during collection. tests/sleep.test.ts checks the steps and allocations deterministically.
// bun tests/sleeping-workers-browser-runner.ts [--rounds=N] [ENGINE…]

const { values, positionals } = parseArgs({
  options: { rounds: { type: "string", default: "8" } },
  allowPositionals: true,
})
const rounds = Number(values.rounds)
/** Far above the slowest passing run, which takes a few seconds per round. */
const DEADLINE_MS = 60_000 + rounds * 10_000

await runIsolatedPages({
  label: "sleeping-workers-browser",
  port: 0,
  names: positionals.length ? positionals : Object.keys(engines),
  sources: {
    ...runtimeHostRoutes,
    "/heavy-heap-worker.js": "fixtures/heavy-heap-worker.ts",
    "/sleeping-workers.js": "sleeping-workers-browser.ts",
  },
  deadlineMs: DEADLINE_MS,
  async evaluate(page, { engine }) {
    const pauses: number[] = []
    for (let round = 0; round < rounds; round++) {
      const report = await page.evaluate(async () => {
        const modUrl = "/sleeping-workers.js"
        const suite: typeof import("./sleeping-workers-browser.js") = await import(modUrl)
        return suite.sleepingWorkersRound()
      })
      console.log(`${engine} round ${round}: ${report.pause} ms, slept for ${report.sleeps.join()}`)
      if (report.isJavaScriptCore !== (engine === "webkit"))
        throw new Error(`${engine}: the runtime took it for another engine`)
      if (report.errors.length) throw new Error(`${engine}: ${report.errors.join("\n")}`)
      pauses.push(report.pause)
    }
    if (pauses.length === 0) throw new Error(`${engine}: no round ran`)
    return { engine, pauses }
  },
})
