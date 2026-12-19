import { engines, runIsolatedPages } from "./isolated-page-runner.js"

// Engine behavior the runtime relies on, in Chromium, Firefox and WebKit: timed Atomics.waitAsync
// under racing notifies, and the request that makes Chromium collect dropped memories.
await runIsolatedPages({
  label: "wait-async-browser",
  port: 0,
  sources: {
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
    return { waits, collection }
  },
})
