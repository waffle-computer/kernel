/** What bytes cost on their way between two memories, and what the modules cost to start. Usage: bun bytes/browser.ts ENGINE */
import { mkdtemp, rm } from "node:fs/promises"
import { loadavg } from "node:os"
import { ENGINES, type Engine, PLAYWRIGHT } from "../../home/browsers.ts"
import { SCRATCH } from "../../combined/places.ts"
import { MODULES } from "../core.ts"
import { type Costs, FILES } from "./bytes.ts"
import type { StartCosts } from "./starts.ts"

/** The build of Playwright records a stack for every async step. The Firefox that people have does not. */
const FIREFOX_PREFS = { "javascript.options.asyncstack": false }
const HERE = import.meta.dir
const ISOLATED = { "Cross-Origin-Opener-Policy": "same-origin", "Cross-Origin-Embedder-Policy": "require-corp" }
const engine = (process.argv[2] ?? "chromium") as Engine
const scratch = await mkdtemp(`${SCRATCH}/wb-`)
const built = await Bun.build({ entrypoints: [`${HERE}/page.ts`], outdir: scratch, target: "browser" })
if (!built.success) throw new Error(built.logs.join("\n"))
const paths = new Map(FILES.map((name) => [`/${name}.wasm`, `${HERE}/../out/bytes/${name}.wasm`]).concat(MODULES.map((name) => [`/${name}.wasm`, `${HERE}/../out/plain/${name}.wasm`])) as [string, string][])
paths.set("/page.js", `${scratch}/page.js`)
const server = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  fetch(request) {
    const { pathname } = new URL(request.url)
    if (pathname === "/") return new Response("<!doctype html><link rel=icon href=data:,><script type=module src=/page.js></script>", { headers: { ...ISOLATED, "content-type": "text/html" } })
    const path = paths.get(pathname)
    return path ? new Response(Bun.file(path), { headers: ISOLATED }) : new Response("", { status: 404 })
  },
})
const playwright = await import(PLAYWRIGHT)
const browser = await playwright[engine].launch({ headless: true, executablePath: ENGINES[engine], ...(engine === "firefox" && { firefoxUserPrefs: FIREFOX_PREFS }) })
try {
  const page = await browser.newPage()
  await page.goto(server.url.href)
  await page.waitForFunction("globalThis.costs")
  const { copies, starts } = (await page.evaluate("costs()")) as { copies: Costs; starts: StartCosts }
  console.log(engine, browser.version(), "load", loadavg().map((n) => n.toFixed(1)).join(" "), new Date().toISOString())
  console.log("ns per copy, by bytes")
  console.table(copies)
  console.log("ms")
  console.table(starts)
} finally {
  await browser.close()
  server.stop(true)
  await rm(scratch, { recursive: true, force: true })
}
