import { buildHandlerErrorGuests } from "./fixtures/handler-error-guests.js"
import { expectedOutcome } from "./fixtures/handler-error-run.js"
import { engines, runIsolatedPages } from "./isolated-page-runner.js"

// The guests of handler-errors.test.ts in Chromium, Firefox and WebKit. Engines throw different
// errors for a stack overflow, so only a real one shows that each ends the program.

const guests = await buildHandlerErrorGuests()
const manifest = guests.map(({ wait, ending }) => ({ wait, ending }))
const route = ({ wait, ending }: (typeof manifest)[number]) => `/handler-${ending}-${wait}.wasm`
const routes = new Map(guests.map((guest) => [route(guest), guest.bytes]))
const requestedEngines = process.argv.length > 2 ? process.argv.slice(2) : Object.keys(engines)

await runIsolatedPages({
  label: "handler-errors-browser",
  port: 0,
  names: requestedEngines,
  parallelEngines: true,
  sources: {
    "/fs-worker.js": "../browser/fs-worker.ts",
    "/notification-worker.js": "../browser/notification-worker.ts",
    "/preview1-worker.js": "../browser/preview1-worker.ts",
    "/process-owner-worker.js": "../browser/process-owner-worker.ts",
    "/handler-errors-tests.js": "handler-errors-browser.ts",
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
    const entries = manifest.map((guest) => ({ ...guest, url: route(guest) }))
    const outcomes = await page.evaluate(async (fetched) => {
      const modUrl = "/handler-errors-tests.js"
      const suite: typeof import("./handler-errors-browser.js") = await import(modUrl)
      const binaries = await Promise.all(
        fetched.map(async ({ wait, ending, url }) => {
          const response = await fetch(url)
          return { wait, ending, bytes: new Uint8Array(await response.arrayBuffer()) }
        }),
      )
      return suite.runHandlerErrorsBrowser(binaries)
    }, entries)
    console.log(JSON.stringify({ engine, outcomes }))
    const failed = outcomes.filter(
      (outcome) => JSON.stringify(outcome) !== JSON.stringify(expectedOutcome(outcome)),
    )
    if (failed.length)
      throw new Error(`${engine}: handler error guests failed: ${JSON.stringify(failed)}`)
    return { engine, guests: outcomes.length }
  },
})
