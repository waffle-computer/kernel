/**
 * Which calls of the browser's drawing interfaces keep the page's own thread, on a first visit and after a reload.
 * Usage: bun blocked.ts ENGINE FOLDER_OF_A_BUILT_PAGE
 */
import { mkdtemp, rm } from "node:fs/promises"
import { ENGINES, type Engine, PLAYWRIGHT, settingsOf } from "../../home/browsers.ts"

const [engine, folder] = process.argv.slice(2) as [Engine, string]
const HEADERS = { "Cross-Origin-Opener-Policy": "same-origin", "Cross-Origin-Embedder-Policy": "require-corp" }
const server = Bun.serve({
  port: 0, hostname: "127.0.0.1",
  async fetch(request) {
    const { pathname } = new URL(request.url)
    const file = Bun.file(`${folder}${pathname === "/" ? "/index.html" : pathname}`)
    return (await file.exists()) ? new Response(file, { headers: HEADERS }) : new Response("Not found", { status: 404, headers: HEADERS })
  },
})
/** Runs in the page before its own scripts. */
const watch = (): void => {
  const calls: [name: string, at: number, ms: number][] = []
  const gaps: [at: number, ms: number][] = []
  Object.assign(globalThis, { blocked: { calls, gaps } })
  const wrap = (owner: object, prefix: string): void => {
    for (const [name, { value }] of Object.entries(Object.getOwnPropertyDescriptors(owner))) {
      if (typeof value !== "function" || name === "constructor") continue
      Reflect.set(owner, name, function (this: unknown, ...args: unknown[]) {
        const started = performance.now()
        const result: unknown = Reflect.apply(value, this, args)
        const ms = performance.now() - started
        if (ms >= 3) calls.push([`${prefix}.${name}`, Math.round(started), Math.round(ms)])
        return result
      })
    }
  }
  wrap(WebGL2RenderingContext.prototype, "gl")
  wrap(CanvasRenderingContext2D.prototype, "canvas")
  wrap(HTMLCanvasElement.prototype, "element")
  if (globalThis.OffscreenCanvasRenderingContext2D) wrap(OffscreenCanvasRenderingContext2D.prototype, "offscreen")
  const { port1, port2 } = new MessageChannel()
  let last = performance.now()
  port1.onmessage = () => {
    const now = performance.now()
    if (now - last > 15) gaps.push([Math.round(last), Math.round(now - last)])
    last = now
    if (now < 1200) port2.postMessage(0)
  }
  port2.postMessage(0)
}
const profile = await mkdtemp(`${process.env.LAB_SCRATCH ?? "/work/tmp"}/start-blocked-`)
const playwright = await import(PLAYWRIGHT)
const context = await playwright[engine].launchPersistentContext(profile, { executablePath: ENGINES[engine], headless: true, viewport: { width: 1280, height: 800 }, ...(engine === "chromium" && { args: ["--enable-gpu", "--ignore-gpu-blocklist"] }), ...settingsOf(engine) })
await context.addInitScript(watch)
const page = context.pages()[0] ?? (await context.newPage())
for (const visit of ["cold", "reload"]) {
  await (visit === "cold" ? page.goto(`http://127.0.0.1:${server.port}/`) : page.reload())
  await Bun.sleep(1500)
  const { calls, gaps, marks, parallel } = await page.evaluate(() => ({
    ...(globalThis as unknown as { blocked: { calls: unknown[]; gaps: unknown[] } }).blocked,
    marks: performance.getEntriesByType("mark").map(({ name, startTime }) => `${name} ${Math.round(startTime)}`),
    parallel: document.createElement("canvas").getContext("webgl2")?.getExtension("KHR_parallel_shader_compile") != null,
  }))
  console.log(JSON.stringify({ engine, folder: folder.split("/").pop(), visit, parallel, gaps, calls, marks }))
}
await context.close()
await rm(profile, { recursive: true, force: true, maxRetries: 5 })
server.stop(true)
