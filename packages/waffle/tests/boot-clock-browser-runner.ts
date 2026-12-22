import { compileBootClockGuests } from "./fixtures/boot-clock-guests.js"
import { engines, runIsolatedPages } from "./isolated-page-runner.js"

const guests = await compileBootClockGuests()
const BIN = "/boot-clock-bin"

await runIsolatedPages({
  label: "boot-clock-browser",
  port: 0,
  sources: {
    "/tests.js": "boot-clock-browser.ts",
    "/preview1-worker.js": "../browser/preview1-worker.ts",
    "/fs-worker.js": "../browser/fs-worker.ts",
    "/notification-worker.js": "../browser/notification-worker.ts",
    "/process-owner-worker.js": "../browser/process-owner-worker.ts",
    "/skewed-fs-worker.js": "fixtures/skewed-fs-worker.ts",
    "/skewed-preview1-worker.js": "fixtures/skewed-preview1-worker.ts",
    "/skewed-process-owner-worker.js": "fixtures/skewed-process-owner-worker.ts",
  },
  route(path, headers) {
    if (path === "/boot-clock-guests.json")
      return Response.json(Array.from(guests.keys()), { headers })
    const binary = path.startsWith(BIN) ? guests.get(path.slice(BIN.length)) : undefined
    if (!binary) return undefined
    return new Response(binary, { headers: { ...headers, "content-type": "application/wasm" } })
  },
  names: process.argv.length > 2 ? process.argv.slice(2) : Object.keys(engines),
  parallelEngines: true,
  async evaluate(page) {
    const engine = page.context().browser()?.browserType().name()
    const reports = await page.evaluate(async (bin) => {
      const path = "/tests.js"
      const fixture: typeof import("./boot-clock-browser.js") = await import(path)
      const paths = (await (await fetch("/boot-clock-guests.json")).json()) as string[]
      const guests: Record<string, Uint8Array<ArrayBuffer>> = {}
      for (const guest of paths)
        guests[guest] = new Uint8Array(await (await fetch(bin + guest)).arrayBuffer())
      return fixture.runBootClockBrowser(guests)
    }, BIN)
    console.log(JSON.stringify({ engine, reports }))
    const violated = Object.entries(reports).filter(([, report]) => report.violations.length > 0)
    if (violated.length > 0)
      throw new Error(`${engine}: boot clock violations: ${JSON.stringify(violated)}`)
    return { boots: Object.keys(reports) }
  },
})
