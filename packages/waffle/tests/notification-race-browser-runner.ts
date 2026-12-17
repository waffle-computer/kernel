import { navigateTestPage } from "../testing/browser-navigation.js"
import { resolve } from "node:path"
import { BrowserRunnerLifecycle, browserBundle } from "../testing/browser-runner-lifecycle.js"

const engines = ["chromium", "firefox", "webkit"] as const
const isEngine = (name: string): name is (typeof engines)[number] =>
  engines.some((engine) => engine === name)
// The lost wake these cases guard against is WebKit's; other engines run them on request.
const names = process.argv.length > 2 ? process.argv.slice(2) : ["webkit"]
const lifecycle = new BrowserRunnerLifecycle(120_000)
try {
  await lifecycle.init()
  const origin = lifecycle.serve({
    "/": "<!doctype html><title>Notification relay race</title>",
    "/cases.js": await browserBundle(resolve(import.meta.dir, "notification-race-cases.ts")),
    "/helper.js": await browserBundle(
      resolve(import.meta.dir, "../browser/notification-worker.ts"),
    ),
  })
  for (const name of names) {
    if (!isEngine(name)) throw new Error(`unknown browser engine ${name}`)
    const browser = await lifecycle.launch(name)
    try {
      const page = await browser.newPage()
      await navigateTestPage(page, origin, { waitUntil: "commit" })
      const result = await page.evaluate(async () => {
        const path = "/cases.js"
        const cases: typeof import("./notification-race-cases.js") = await import(path)
        const helper = new URL("/helper.js", location.href).href
        return {
          revoke: await cases.notificationRevokeParkCase(helper),
          retired: await cases.notificationRetiredParkCase(helper),
          race: await cases.notificationRelayRaceCase(helper),
        }
      })
      console.log(JSON.stringify({ engine: name, version: browser.version(), result }))
    } finally {
      await lifecycle.closeBrowser(browser)
    }
  }
} finally {
  await lifecycle.close()
}
