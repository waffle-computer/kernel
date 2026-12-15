import { engines, runIsolatedPages } from "./isolated-page-runner.js"
import { compileLazySigintGuest } from "./fixtures/lazy-sigint-guest.js"

const guestWasm = await compileLazySigintGuest("lazy/sigint-target")

// Exercises the production `supervisePathWaits` route with a real handled SIGINT cancelling a
// parked lazy path lookup across real browser Workers.
await runIsolatedPages({
  label: "vfs-lazy-paths-browser",
  port: 0,
  sources: {
    "/tests.js": "vfs-lazy-paths-browser.ts",
    "/fs-worker.js": "../browser/fs-worker.ts",
    "/process-owner-worker.js": "../browser/process-owner-worker.ts",
    "/preview1-worker.js": "../browser/preview1-worker.ts",
    "/notification-worker.js": "../browser/notification-worker.ts",
  },
  route: (path, headers) => {
    if (path !== "/lazy-sigint-guest.wasm") return undefined
    return new Response(guestWasm, {
      headers: { ...headers, "content-type": "application/wasm" },
    })
  },
  names: process.argv.length > 2 ? process.argv.slice(2) : Object.keys(engines),
  async evaluate(page) {
    const engine = page.context().browser()?.browserType().name()
    const report = await page.evaluate(async () => {
      const path = "/tests.js"
      const fixture: typeof import("./vfs-lazy-paths-browser.js") = await import(path)
      return fixture.lazySigintBrowserCase()
    })
    console.log(JSON.stringify({ engine, report }))
    if (report.exitCode !== 0 || report.stdout !== "HE\n" || !report.materializerAborted) {
      throw new Error(`${engine}: unexpected lazy SIGINT report: ${JSON.stringify(report)}`)
    }
    return { engine, ...report }
  },
})
