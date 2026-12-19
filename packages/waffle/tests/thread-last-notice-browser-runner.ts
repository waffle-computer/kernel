import { ProcessExitKind } from "../proc/types.js"
import { lastPipeGuest, PIPE_ANSWERS } from "./fixtures/last-pipe-guest.js"
import { GO } from "./fixtures/sibling-guests.js"
import { engines, runIsolatedPages } from "./isolated-page-runner.js"
import { runtimeHostRoutes } from "./runtime-host-sources.js"

// The page reads a thread's last pipe notice only after the thread's end in Chromium, Firefox and
// WebKit. Firefox drops a message that carries shared memory when its sender closed the port before
// it was read, so no other engine shows a Worker that closes too early.

const GUEST = "/last-pipe.wasm"
const guest = await lastPipeGuest()

await runIsolatedPages({
  label: "thread-last-notice-browser",
  port: 0,
  names: process.argv.length > 2 ? process.argv.slice(2) : Object.keys(engines),
  parallelEngines: true,
  sources: {
    ...runtimeHostRoutes,
    "/thread-last-notice-tests.js": "thread-last-notice-browser.ts",
  },
  route(pathname, responseHeaders) {
    if (pathname !== GUEST) return undefined
    return new Response(guest, {
      headers: { ...responseHeaders, "content-type": "application/wasm" },
    })
  },
  async evaluate(page) {
    const engine = page.context().browser()?.browserType().name() ?? "unknown"
    const outcome = await page.evaluate(
      async ({ url, go, answers }) => {
        const modUrl = "/thread-last-notice-tests.js"
        const suite: typeof import("./thread-last-notice-browser.js") = await import(modUrl)
        const bytes = new Uint8Array(await (await fetch(url)).arrayBuffer())
        return suite.readLastNoticeLate({ bytes, go, answers })
      },
      { url: GUEST, go: GO, answers: PIPE_ANSWERS },
    )
    console.log(JSON.stringify({ engine, ...outcome }))
    const { kind, code } = (outcome.exit ?? {}) as { kind?: unknown; code?: unknown }
    const exited = kind === ProcessExitKind.EXITED && code === 0
    if (outcome.dropped) throw new Error(`${engine}: the thread's last notice was dropped`)
    if (!exited || outcome.read === 0 || outcome.answers.some(Boolean) || outcome.errors.length)
      throw new Error(`${engine}: the pipe did not outlive its thread`)
    return { engine, read: outcome.read }
  },
})
