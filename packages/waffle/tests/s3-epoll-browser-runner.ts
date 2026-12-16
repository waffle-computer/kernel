import { buildS3EpollGuests, type S3GuestBinaries } from "./fixtures/s3-epoll-guests.js"
import { engines, runIsolatedPages } from "./isolated-page-runner.js"

const S3_WASM_ENTRIES: readonly (readonly [keyof S3GuestBinaries, string])[] = [
  ["pollrdhup", "/s3-pollrdhup.wasm"],
  ["epollCore", "/s3-epoll-core.wasm"],
  ["execParent", "/s3-exec-parent.wasm"],
  ["execChild", "/s3-exec-child.wasm"],
  ["execTrigger", "/s3-exec-trigger.wasm"],
  ["scmRights", "/s3-scm-rights.wasm"],
  ["signalfdFork", "/s3-signalfd-fork.wasm"],
]

const built = await buildS3EpollGuests()
const routes = new Map<string, Uint8Array<ArrayBuffer>>(
  S3_WASM_ENTRIES.map(([key, route]) => [route, new Uint8Array(built[key])]),
)

const requestedEngines = process.argv.length > 2 ? process.argv.slice(2) : Object.keys(engines)

await runIsolatedPages({
  label: "s3-epoll-browser",
  port: 0,
  names: requestedEngines,
  parallelEngines: true,
  sources: {
    "/fs-worker.js": "../browser/fs-worker.ts",
    "/notification-worker.js": "../browser/notification-worker.ts",
    "/preview1-worker.js": "../browser/preview1-worker.ts",
    "/process-owner-worker.js": "../browser/process-owner-worker.ts",
    "/s3-tests.js": "s3-epoll-browser.ts",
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
    const browserName = page.context().browser()?.browserType().name() ?? "unknown"
    const summary = await page.evaluate(async (entries) => {
      const modUrl = "/s3-tests.js"
      const suite: typeof import("./s3-epoll-browser.js") = await import(modUrl)
      const fetched = await Promise.all(
        entries.map(async ([key, url]) => {
          const response = await fetch(url)
          return [key, new Uint8Array(await response.arrayBuffer())] as const
        }),
      )
      return suite.runS3EpollBrowser(Object.fromEntries(fetched) as Record<string, Uint8Array>)
    }, S3_WASM_ENTRIES)
    console.log(JSON.stringify({ engine: browserName, ...summary }))
    if (Object.values(summary).some((passed) => !passed)) {
      throw new Error(`${browserName}: s3 epoll browser suite failed: ${JSON.stringify(summary)}`)
    }
    return { engine: browserName, ...summary }
  },
})
