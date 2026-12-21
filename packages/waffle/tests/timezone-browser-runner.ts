import { engines, runIsolatedPages } from "./isolated-page-runner.js"

await runIsolatedPages({
  label: "timezone-browser",
  port: 0,
  sources: {
    "/tests.js": "timezone-browser.ts",
    "/preview1-worker.js": "../browser/preview1-worker.ts",
    "/fs-worker.js": "../browser/fs-worker.ts",
    "/notification-worker.js": "../browser/notification-worker.ts",
    "/process-owner-worker.js": "../browser/process-owner-worker.ts",
  },
  names: process.argv.length > 2 ? process.argv.slice(2) : Object.keys(engines),
  parallelEngines: true,
  async evaluate(page) {
    const engine = page.context().browser()?.browserType().name()
    const report = await page.evaluate(async () => {
      const path = "/tests.js"
      const fixture: typeof import("./timezone-browser.js") = await import(path)
      return fixture.runTimezoneBrowser("Asia/Tokyo")
    })
    console.log(JSON.stringify({ engine, ...report }))
    if (report.violations.length > 0) {
      throw new Error(`${engine}: timezone browser violations: ${JSON.stringify(report)}`)
    }
    return { engine, ...report }
  },
})
