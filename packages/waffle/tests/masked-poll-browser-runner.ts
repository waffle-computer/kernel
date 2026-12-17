import { ENOMEM } from "../core/control/errno.js"
import { buildMaskedPollGuests } from "./fixtures/masked-poll-guests.js"
import { engines, runIsolatedPages } from "./isolated-page-runner.js"

// The `runtime_proc.ppoll` guests of masked-poll.test.ts in Chromium, Firefox and WebKit. Each
// guest checks its own outcomes; a run fails when any guest exits other than 0.

const built = await buildMaskedPollGuests()
const routes = new Map(built.map(({ guest, bytes }) => [`/masked-poll-${guest}.wasm`, bytes]))
const manifest = built.map(({ guest, checks }) => ({ guest, checks }))
const requestedEngines = process.argv.length > 2 ? process.argv.slice(2) : Object.keys(engines)

await runIsolatedPages({
  label: "masked-poll-browser",
  port: 0,
  names: requestedEngines,
  parallelEngines: true,
  sources: {
    "/fs-worker.js": "../browser/fs-worker.ts",
    "/notification-worker.js": "../browser/notification-worker.ts",
    "/preview1-worker.js": "../browser/preview1-worker.ts",
    "/process-owner-worker.js": "../browser/process-owner-worker.ts",
    "/masked-poll-tests.js": "masked-poll-browser.ts",
  },
  route(pathname, responseHeaders) {
    const payload = routes.get(pathname)
    return payload
      ? new Response(payload, {
          headers: { ...responseHeaders, "content-type": "application/wasm" },
        })
      : undefined
  },
  async evaluate(page) {
    const engine = page.context().browser()?.browserType().name() ?? "unknown"
    const { outcomes, allocation } = await page.evaluate(async (entries) => {
      const modUrl = "/masked-poll-tests.js"
      const suite: typeof import("./masked-poll-browser.js") = await import(modUrl)
      const binaries = await Promise.all(
        entries.map(async ({ guest, checks }) => {
          const response = await fetch(`/masked-poll-${guest}.wasm`)
          return { guest, checks, bytes: new Uint8Array(await response.arrayBuffer()) }
        }),
      )
      const outcomes = await suite.runMaskedPollBrowser(binaries)
      // Last: it uses up the page's address space.
      return { outcomes, allocation: suite.failedAllocationErrno() }
    }, manifest)
    console.log(JSON.stringify({ engine, outcomes, allocation }))
    const failed = outcomes.filter(
      ({ exit }) => JSON.stringify(exit) !== JSON.stringify({ kind: "exited", code: 0, status: 0 }),
    )
    if (failed.length)
      throw new Error(`${engine}: masked poll guests failed: ${JSON.stringify(failed)}`)
    if (allocation.errno !== ENOMEM)
      throw new Error(`${engine}: a failed allocation gave ${JSON.stringify(allocation)}`)
    return { engine, guests: outcomes.length }
  },
})
