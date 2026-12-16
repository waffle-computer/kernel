import { resolve } from "node:path"
import { navigateTestPage } from "../testing/browser-navigation.js"
import { BrowserRunnerLifecycle, browserBundle } from "../testing/browser-runner-lifecycle.js"
import { checkThreadLimitsResult, threadLimitsSources } from "./thread-limits-command.js"

if (process.argv[2] === "ios-safari") {
  const { nativeMain } = await import("../testing/page-runner/native.js")
  const { commandAdapter } = await import("./page-runner/command-suites.js")
  process.exit(await nativeMain(commandAdapter("thread-limits"), process.argv.slice(3), {}))
}

const engines = ["chromium", "firefox", "webkit"] as const
const isEngine = (name: string): name is (typeof engines)[number] =>
  engines.some((engine) => engine === name)
const names = process.argv.length > 2 ? process.argv.slice(2) : ["chromium"]
const lifecycle = new BrowserRunnerLifecycle(600_000)

async function prove(name: (typeof engines)[number], origin: string): Promise<void> {
  const browser = await lifecycle.launch(name)
  try {
    const page = await browser.newPage()
    await navigateTestPage(page, origin)
    const result = await page.evaluate(async () => {
      const path = "/thread-limits.js"
      const cases: typeof import("./thread-limits-browser.js") = await import(path)
      return cases.threadLimitsCommand()
    })
    checkThreadLimitsResult(result)
    console.log(JSON.stringify({ engine: name, version: browser.version(), result }))
  } finally {
    await lifecycle.closeBrowser(browser)
  }
}

try {
  await lifecycle.init()
  const routes: Record<string, Blob | string> = {
    "/": "<!doctype html><title>Thread limits</title>",
  }
  for (const [route, source] of Object.entries(threadLimitsSources))
    routes[route] = await browserBundle(resolve(import.meta.dir, source))
  const origin = lifecycle.serve(routes)
  for (const name of names) {
    if (!isEngine(name)) throw new Error(`unknown browser engine ${name}`)
    await prove(name, origin)
  }
} finally {
  await lifecycle.close()
}
