/**
 * Real Workers make the fast calls, and the page marks and ends one after the other. Says how often a marked one still won
 * the lock, how often somebody took it over, and how often a call changed the tables without the lock.
 * Usage: bun run.ts ENGINE [MS]. FAULT=1: the lock is given back as before `2c3c4ba5d`.
 */
import { mkdtemp, rm } from "node:fs/promises"
import { loadavg } from "node:os"
import { CHECKED, noteMisuse } from "../../../files/checked.ts"
import { ENGINES, type Engine, PLAYWRIGHT, settingsOf } from "../../../home/browsers.ts"
import { SCRATCH } from "../../places.ts"

const [engine = "chromium", ms = "20000"] = process.argv.slice(2) as [Engine, string?]
const HERE = import.meta.dir
const HEADERS = { "Cross-Origin-Opener-Policy": "same-origin", "Cross-Origin-Embedder-Policy": "require-corp" }
const RIGHT = "    kernel.mutex.releaseFor(owner)\n    return false\n"
const scratch = await mkdtemp(`${SCRATCH}/taken-`)
const TAKE = "  function take(): boolean {\n"
/** The code as it is, with a place in front of the lock where the test can put a Worker aside, as the system may at any time. */
async function build(): Promise<void> {
  const changes: (readonly [string, string])[] = [[TAKE, `${TAKE}    globalThis.beforeTake()\n`]]
  if (process.env.FAULT) changes.push([RIGHT, "    Atomics.store(words, HEAD + Head.LOCK, 0)\n    return false\n"])
  const plugins: Bun.BunPlugin[] = [{
    name: "aside",
    setup(builder) {
      builder.onLoad({ filter: /combined\/core\/fast\.ts$/ }, async ({ path }) => {
        let contents = await Bun.file(path).text()
        for (const [from, to] of changes) {
          if (contents.split(from).length !== 2) throw new Error("the place to change is not there once")
          contents = contents.replace(from, to)
        }
        return { contents, loader: "ts" }
      })
    },
  }]
  const built = await Bun.build({ entrypoints: [`${HERE}/page.ts`, `${HERE}/worker.ts`], outdir: scratch, naming: "[name].[ext]", target: "browser", format: "esm", plugins, define: CHECKED })
  if (!built.success) throw new Error(built.logs.join("\n"))
}
await build()
const server = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  fetch(request) {
    const { pathname } = new URL(request.url)
    if (pathname === "/") return new Response("<!doctype html><link rel=icon href=data:,><script type=module src=/page.js></script>", { headers: { ...HEADERS, "content-type": "text/html" } })
    return ["/page.js", "/worker.js"].includes(pathname) ? new Response(Bun.file(scratch + pathname), { headers: HEADERS }) : new Response("", { status: 404 })
  },
})
const playwright = await import(PLAYWRIGHT)
const browser = await playwright[engine].launch({ headless: true, executablePath: ENGINES[engine], ...settingsOf(engine) })
let isRight = false
try {
  const page = await browser.newPage()
  // A Worker says so when it ends itself after its mark.
  page.on("pageerror", (error: Error) => {
    noteMisuse(error.message)
    if (!error.message.includes("told to stop")) console.log(engine, "page error", error.message)
  })
  await page.goto(server.url.href)
  await page.waitForFunction("globalThis.run")
  const late = Bun.sleep(Number(ms) + 30_000).then(() => { throw new Error("HANG") })
  const result = (await Promise.race([page.evaluate(`run(${Number(ms)})`), late])) as { without: number; refused: number; failures: string[] }
  isRight = result.without === 0 && result.refused === 0 && result.failures.length === 0
  console.log(engine, browser.version(), process.env.FAULT ? "with the fault" : "as it is", isRight ? "right" : "WRONG", JSON.stringify(result), "load", loadavg()[0]!.toFixed(1))
} catch (error) {
  console.log(engine, "FAILED", String(error).slice(0, 1500))
} finally {
  await browser.close()
  server.stop(true)
  await rm(scratch, { recursive: true, force: true })
}
process.exit(isRight ? 0 : 1)
