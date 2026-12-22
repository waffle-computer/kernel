import type { Page } from "playwright"
import { engines, runIsolatedPages } from "./isolated-page-runner.js"
import { runtimeHostRoutes } from "./runtime-host-sources.js"

const COLLECTION_PAUSE_MS = 250
/** Far above the slowest passing run. Firefox frees a page a few collections after it went. */
const COLLECTIONS = 120

/**
 * An idle page's waits must not keep it in memory after it is gone. The case does not run in WebKit,
 * which keeps even an empty frame in this check, so it would show nothing about the waits.
 */
async function pageReleaseCase(page: Page): Promise<{ readonly collections: number }> {
  const errors = await page.evaluate(async () => {
    const path = "/page-release.js"
    const fixture: typeof import("./page-release-browser.js") = await import(path)
    return fixture.leaveIdlePages()
  })
  if (errors.length) throw new Error(errors.join("\n"))
  let alive = 0
  for (let collections = 1; collections <= COLLECTIONS; collections++) {
    await page.requestGC()
    await page.waitForTimeout(COLLECTION_PAUSE_MS)
    alive = await page.evaluate(async () => {
      const path = "/page-release.js"
      const fixture: typeof import("./page-release-browser.js") = await import(path)
      return fixture.pagesAlive()
    })
    if (alive === 0) return { collections }
  }
  throw new Error(`${alive} pages are still in memory after they were left`)
}

// Engine behavior the runtime relies on, in Chromium, Firefox and WebKit: timed Atomics.waitAsync
// under racing notifies, the request that makes Chromium collect dropped memories, that a
// scripted `pagehide` ends no wait, and the release of a page that was left while it waited, except
// in WebKit.
await runIsolatedPages({
  label: "wait-async-browser",
  port: 0,
  sources: {
    ...runtimeHostRoutes,
    "/page-release.js": "page-release-browser.ts",
    "/tests.js": "wait-async-browser.ts",
    "/collection-request.js": "collection-request-browser.ts",
    "/waiter.js": "fixtures/wait-async-waiter.ts",
    "/notifier.js": "fixtures/wait-async-notifier.ts",
  },
  names: process.argv.length > 2 ? process.argv.slice(2) : Object.keys(engines),
  async evaluate(page, { engine }) {
    const waits = await page.evaluate(async () => {
      const path = "/tests.js"
      const fixture: typeof import("./wait-async-browser.js") = await import(path)
      return fixture.waitAsyncBrowserCases()
    })
    const collection = await page.evaluate(async (name) => {
      const path = "/collection-request.js"
      const fixture: typeof import("./collection-request-browser.js") = await import(path)
      return fixture.collectionRequestCase(name)
    }, engine)
    const scripted = await page.evaluate(async () => {
      const path = "/page-release.js"
      const fixture: typeof import("./page-release-browser.js") = await import(path)
      return fixture.scriptedPageHides()
    })
    if (engine === "webkit") return { waits, collection, scripted }
    return { waits, collection, scripted, release: await pageReleaseCase(page) }
  },
})
