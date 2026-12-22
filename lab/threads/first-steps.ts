/** What the first start of a program in a page consists of, on fresh pages. Usage: first-steps.ts ENGINE PAGES PROGRAM... */
import { loadavg } from "node:os"
import { PROGRAMS, WAFFLIFY } from "../combined/places.ts"
import { ENGINES, type Engine, PLAYWRIGHT, settingsOf } from "../home/browsers.ts"

const [engine, pages, ...names] = process.argv.slice(2) as [Engine, string, ...string[]]
const built = await Bun.build({ entrypoints: [`${import.meta.dir}/first-worker.ts`], target: "browser", format: "esm", minify: true })
const code = await built.outputs[0]!.text()
const answer = (body: string | Blob, type: string): Response =>
  new Response(body, { headers: { "Content-Type": type, "Cache-Control": "no-store", "Cross-Origin-Opener-Policy": "same-origin", "Cross-Origin-Embedder-Policy": "require-corp" } })
const server = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  fetch(request) {
    const { pathname } = new URL(request.url)
    if (pathname === "/worker.js") return answer(code, "text/javascript")
    if (pathname === "/wafflify.wasm") return answer(Bun.file(WAFFLIFY), "application/wasm")
    if (pathname.endsWith(".wasm")) return answer(Bun.file(`${PROGRAMS}${pathname}`), "application/wasm")
    return answer("<!doctype html>", "text/html")
  },
})
const median = (list: readonly number[]): number => list.toSorted((a, b) => a - b)[list.length >> 1]!
for (const name of names) {
  const all = new Map<string, number[]>()
  let version = ""
  for (let i = 0; i < Number(pages); i++) {
    // A browser of its own each time, or the second page would find compiled code.
    const browser = await (await import(PLAYWRIGHT))[engine].launch({ executablePath: ENGINES[engine], ...settingsOf(engine) })
    version = browser.version()
    const page = await browser.newPage()
    await page.goto(server.url.href)
    const ms: Record<string, number> = await page.evaluate(async (name: string) => {
      const source = new Uint8Array(await (await fetch(`/${name}.wasm`)).arrayBuffer())
      const worker = new Worker("/worker.js", { type: "module" })
      return new Promise((resolve, reject) => {
        worker.onmessage = ({ data }) => resolve(data)
        worker.onerror = ({ message }) => reject(new Error(message))
        worker.postMessage(source)
      })
    }, name)
    for (const [step, time] of Object.entries(ms)) all.set(step, (all.get(step) ?? []).concat(time))
    await browser.close()
  }
  console.log(engine, version, name, Array.from(all, ([step, list]) => `${step} ${median(list).toFixed(1)} (${Math.min(...list).toFixed(1)}-${Math.max(...list).toFixed(1)})`).join(", "), `load ${loadavg()[0]!.toFixed(0)}`)
}
await server.stop(true)
process.exit(0)
