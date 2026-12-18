import { engines, runIsolatedPages } from "./isolated-page-runner.js"
import { runtimeHostRoutes } from "./runtime-host-sources.js"
import { SweepCall } from "./fixtures/stack-overflow-sweep-layout.js"
import { FrameLocals, SWEEP_OFFSETS, sweepSources } from "./fixtures/stack-overflow-sweep.js"
import type { EncodedSweep } from "./stack-overflow-browser.js"

// The guests of stack-overflow.test.ts in Chromium, Firefox and WebKit: how much stack a guest has,
// what the engine throws when it runs out, and who can catch that are each engine's own behaviour.

const requestedEngines = process.argv.length > 2 ? process.argv.slice(2) : Object.keys(engines)

const encode = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64")
const sweeps: EncodedSweep[] = await Promise.all(
  Object.values(SweepCall).map(async (call) => {
    const { parent, child, leaf } = await sweepSources(call, SWEEP_OFFSETS, FrameLocals.BROWSER)
    return {
      call,
      count: SWEEP_OFFSETS.count,
      parent: encode(parent),
      child: encode(child),
      leaf: encode(leaf),
    }
  }),
)

await runIsolatedPages({
  label: "stack-overflow-browser",
  port: 0,
  names: requestedEngines,
  parallelEngines: true,
  sources: { ...runtimeHostRoutes, "/stack-overflow-tests.js": "stack-overflow-browser.ts" },
  async evaluate(page) {
    const engine = page.context().browser()?.browserType().name() ?? "unknown"
    const { failed, swept, guests } = await page.evaluate(async (sources) => {
      const modUrl = "/stack-overflow-tests.js"
      const suite: typeof import("./stack-overflow-browser.js") = await import(modUrl)
      return suite.runStackOverflowBrowser(sources)
    }, sweeps)
    console.log(JSON.stringify({ engine, guests, swept }))
    if (failed.length) throw new Error(`${engine}: ${failed.join("\n")}`)
    return { engine, guests, sweeps: swept.length }
  },
})
