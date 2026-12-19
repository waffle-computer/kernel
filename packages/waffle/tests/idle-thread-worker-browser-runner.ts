import { ProcessExitKind } from "../proc/types.js"
import { awaitWord, GO, MAIN_READY, spawnThread, threaded } from "./fixtures/sibling-guests.js"
import { engines, runIsolatedPages } from "./isolated-page-runner.js"

// A Worker that waits for its process's next thread fails in Chromium, Firefox and WebKit. Only a
// real browser shows that a rejection nobody handles reaches the page.

const GUEST = "/idle-thread.wasm"
const main = spawnThread() + awaitWord(GO) + spawnThread() + awaitWord(MAIN_READY)
const guest = await threaded(main, "")
const requestedEngines = process.argv.length > 2 ? process.argv.slice(2) : Object.keys(engines)

await runIsolatedPages({
  label: "idle-thread-worker-browser",
  port: 0,
  names: requestedEngines,
  parallelEngines: true,
  sources: {
    "/fs-worker.js": "../browser/fs-worker.ts",
    "/notification-worker.js": "../browser/notification-worker.ts",
    "/process-owner-worker.js": "../browser/process-owner-worker.ts",
    "/late-failure-worker.js": "fixtures/late-failure-worker.ts",
    "/idle-thread-worker-tests.js": "idle-thread-worker-browser.ts",
  },
  route(pathname, responseHeaders) {
    if (pathname !== GUEST) return undefined
    return new Response(guest, {
      headers: { ...responseHeaders, "content-type": "application/wasm" },
    })
  },
  async evaluate(page) {
    const engine = page.context().browser()?.browserType().name() ?? "unknown"
    const outcomes = await page.evaluate(
      async ({ url, next, finish }) => {
        const modUrl = "/idle-thread-worker-tests.js"
        const suite: typeof import("./idle-thread-worker-browser.js") = await import(modUrl)
        const bytes = new Uint8Array(await (await fetch(url)).arrayBuffer())
        return suite.runIdleThreadWorker({ bytes, next, finish })
      },
      { url: GUEST, next: GO, finish: MAIN_READY },
    )
    console.log(JSON.stringify({ engine, outcomes }))
    for (const { failure, reported, movedOn, exit } of outcomes) {
      const { kind, code } = (exit ?? {}) as { kind?: unknown; code?: unknown }
      const exited = kind === ProcessExitKind.EXITED && code === 0
      if (!reported || !movedOn || !exited)
        throw new Error(`${engine}: an idle Worker's ${failure} was not handled`)
    }
    return { engine, failures: outcomes.length }
  },
})
