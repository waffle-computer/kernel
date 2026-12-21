import { buildMemoryGuests } from "./fixtures/memory-limit-guests.js"
import { runIsolatedPages } from "./isolated-page-runner.js"
import { runtimeHostRoutes } from "./runtime-host-sources.js"

// Chromium and Firefox limit how many WebAssembly memories a page may hold, its Workers' included.
// WebKit has no such limit, so a page there cannot run out this way.
const limitedEngines = ["chromium", "firefox"]

const guests = Object.entries(await buildMemoryGuests())
const manifest = guests.map(([path, { receipt }]) => ({ path, receipt }))
const binaries = new Map(guests.map(([path, { bytes }]) => [path, bytes]))
// The first fork builds its rewind companion in the browser.
binaries.set(
  "/wafflify.wasm",
  await Bun.file(new URL("../interrupt/wafflify.wasm", import.meta.url)).bytes(),
)

await runIsolatedPages({
  label: "memory-limit-browser",
  port: 0,
  sources: {
    "/tests.js": "memory-limit-browser.ts",
    "/memory-hog.js": "fixtures/memory-hog-worker.ts",
    "/memory-limit-fs-worker.js": "fixtures/memory-limit-fs-worker.ts",
    ...runtimeHostRoutes,
  },
  route(path, headers) {
    if (path === "/guests.json") return Response.json(manifest, { headers })
    const bytes = binaries.get(path)
    return (
      bytes && new Response(bytes, { headers: { ...headers, "Content-Type": "application/wasm" } })
    )
  },
  names: process.argv.length > 2 ? process.argv.slice(2) : limitedEngines,
  evaluate: (page) =>
    page.evaluate(async () => {
      const path = "/tests.js"
      const fixture: typeof import("./memory-limit-browser.js") = await import(path)
      const listed: { path: string; receipt: never }[] = await (await fetch("/guests.json")).json()
      const loaded = await Promise.all(
        listed.map(async ({ path, receipt }) => {
          const bytes = new Uint8Array(await (await fetch(path)).arrayBuffer())
          return [path, { bytes, receipt }] as const
        }),
      )
      return fixture.memoryLimitCases(Object.fromEntries(loaded))
    }),
})
