import { engines, runIsolatedPages } from "./isolated-page-runner.js"
import { runtimeHostRoutes } from "./runtime-host-sources.js"

// The guests of guest-exit-trap.test.ts in Chromium, Firefox and WebKit: whether a trap that
// another module raised stays uncatchable is each engine's own behaviour.

/** A run takes seconds. A page that stops answering fails here, not at the end of the CI job. */
const RUN_DEADLINE_MS = 180_000
const requestedEngines = process.argv.length > 2 ? process.argv.slice(2) : Object.keys(engines)

await runIsolatedPages({
  label: "guest-exit-browser",
  port: 0,
  names: requestedEngines,
  parallelEngines: true,
  deadlineMs: RUN_DEADLINE_MS,
  sources: { ...runtimeHostRoutes, "/guest-exit-tests.js": "guest-exit-browser.ts" },
  async evaluate(page) {
    const engine = page.context().browser()?.browserType().name() ?? "unknown"
    // The page's last line names the guest and the step that a hang stopped at.
    page.on("console", (message) => console.log(`${engine}: ${message.text()}`))
    console.log(`${engine}: page open`)
    const { catchAll, guests } = await page.evaluate(async () => {
      const modUrl = "/guest-exit-tests.js"
      const suite: typeof import("./guest-exit-browser.js") = await import(modUrl)
      return suite.runGuestExitBrowser()
    })
    console.log(JSON.stringify({ engine, catchAll, guests }))
    const wrong = catchAll.filter(
      ({ exit, error }) => exit !== "left with its reason" || error !== "caught",
    )
    const failed = guests.filter(({ passed }) => !passed)
    if (wrong.length || failed.length)
      throw new Error(`${engine}: a guest outlived its exit: ${JSON.stringify({ wrong, failed })}`)
    return { engine, guests: guests.length }
  },
})
