/** What a module Worker's realm offers in each engine, and what a Content-Security-Policy on its script closes. */
import { chromium, firefox, webkit } from "playwright"

const POLICY = "script-src 'self' blob: 'unsafe-eval' 'wasm-unsafe-eval'; connect-src 'none'"
const worker = `
const other = new URL(import.meta.url).searchParams.get("other")
const names = (from) => { const all = new Set(); for (let o = from; o && o !== Object.prototype; o = Object.getPrototypeOf(o)) for (const n of Object.getOwnPropertyNames(o)) all.add(n); return Array.from(all) }
const symbols = Object.getOwnPropertySymbols(globalThis).map(String)
const stuck = (from) => { const all = []; for (let o = from; o && o !== Object.prototype; o = Object.getPrototypeOf(o)) for (const n of Object.getOwnPropertyNames(o)) if (!Object.getOwnPropertyDescriptor(o, n).configurable) all.push(n); return all }
const attempt = async (work) => { try { return String(await work()) } catch (error) { return "refused: " + String(error).slice(0, 120) } }
const blob = URL.createObjectURL(new Blob(["export default 7"], { type: "text/javascript" }))
const far = (what) => attempt(async () => (await import(what)).default)
const tries = {
  "import of a blob": await far(blob),
  "import from another origin": await far(other + "/module.js"),
  "import of that by new Function": await attempt(() => new Function("u", "return import(u).then((m) => m.default)")(other + "/module.js")),
  "import inside a blob": await far(URL.createObjectURL(new Blob(['export { default } from "' + other + '/module.js"'], { type: "text/javascript" }))),
  "import of a data address": await far("data:text/javascript,export default 8"),
  "import from this origin": await far(new URL("/module.js", location.origin).href),
  "eval": await attempt(() => eval("1 + 1")),
  "wasm": await attempt(() => new WebAssembly.Module(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0])) && "compiles"),
  "fetch from another origin": await attempt(async () => (await fetch(other + "/module.js")).status),
}
postMessage({ global: names(globalThis), navigator: names(navigator), symbols, stuck: stuck(globalThis), tries })
`
const headers = { "cross-origin-opener-policy": "same-origin", "cross-origin-embedder-policy": "require-corp", "cross-origin-resource-policy": "cross-origin", "access-control-allow-origin": "*" }
const script = (text: string, more = {}) => new Response(text, { headers: { ...headers, "content-type": "text/javascript", ...more } })
const serve = (name: string) => Bun.serve({ port: 0, fetch(request) {
  const { pathname } = new URL(request.url)
  if (pathname === "/open.js") return script(worker)
  if (pathname === "/closed.js") return script(worker, { "content-security-policy": POLICY })
  if (pathname === "/module.js") return script(`export default "from ${name}"`)
  return new Response("<!doctype html>", { headers: { ...headers, "content-type": "text/html" } })
} })
const [here, other] = [serve("here"), serve("elsewhere")]
const all: Record<string, unknown> = {}
await Promise.all(Object.entries({ chromium, firefox, webkit }).map(async ([name, type]) => {
  const browser = await type.launch()
  try {
    const page = await browser.newPage()
    await page.goto(`http://localhost:${here.port}/`)
    for (const file of ["open", "closed"]) {
      const got = await page.evaluate(([url]) => new Promise((done) => { const w = new Worker(url!, { type: "module" }); w.onmessage = ({ data }) => done(data); w.onerror = (e) => done({ failed: e.message ?? "error" }); setTimeout(() => done({ failed: "silent" }), 20000) }), [`/${file}.js?other=${encodeURIComponent(`http://127.0.0.1:${other.port}`)}`]) as { tries: unknown }
      if (file === "open") all[name] = got
      console.log(`== ${name}, ${file}`, browser.version(), JSON.stringify(got.tries ?? got, null, 1))
    }
  } finally { await browser.close() }
}))
await Bun.write("realm-names.json", JSON.stringify(all))
here.stop(true); other.stop(true)
