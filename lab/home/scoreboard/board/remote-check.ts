/**
 * The scoreboard must not start a page of Waffle OS before the page starts itself. The server holds back the second half of a small page
 * that is built like Waffle OS: a boot screen, a first script, and a desktop that needs something from that script.
 * Usage: bun remote-check.ts [VISITS]
 */
import { ENGINES, type Engine, PLAYWRIGHT } from "../../browsers.ts"
import { buildRemoteScript } from "./lib/server.ts"

const HOLD_MS = 200
const LIMIT_MS = 3000
const FILES: Record<string, string> = {
  "/entry.js": `export const shared = 1
    const boot = document.querySelector("#bootloader")
    if (boot) import("/assets/desktop-1.js").then(({ show }) => { boot.hidden = true; show("~ $") })`,
  "/assets/desktop-1.js": `import { shared } from "/entry.js"
    let text = ""
    export const show = (line) => { text = line }
    export const visibleLines = () => [text].slice(0, shared)
    addEventListener("keydown", ({ key }) => key === "Enter" && show("SB_READY"))`,
}
const HEAD = `<!doctype html><title>check</title><link rel=modulepreload href=/assets/desktop-1.js><script type=module src=/entry.js></script><!--${" ".repeat(4096)}-->`
const encoder = new TextEncoder()
const server = Bun.serve({
  port: 0, hostname: "127.0.0.1",
  fetch(request) {
    const { pathname } = new URL(request.url)
    const file = FILES[pathname]
    if (file) return new Response(file, { headers: { "Content-Type": "text/javascript" } })
    if (pathname !== "/") return new Response("", { status: 404 })
    return new Response(new ReadableStream({
      async start(controller) {
        controller.enqueue(encoder.encode(HEAD))
        await Bun.sleep(HOLD_MS)
        controller.enqueue(encoder.encode("<body><section id=bootloader>booting</section><textarea></textarea>"))
        controller.close()
      },
    }), { headers: { "Content-Type": "text/html" } })
  },
})

const visits = Number(process.argv[2] ?? 10)
const playwright = await import(PLAYWRIGHT)
const content = await buildRemoteScript()
const terminal = { screen: "waffle-os", prompt: String.raw`~ \$$`, dir: "/tmp" }
let bad = 0
for (const engine of ["chromium", "firefox", "webkit"] satisfies Engine[]) {
  const browser = await playwright[engine].launch({ executablePath: ENGINES[engine] })
  const page = await browser.newPage()
  await page.addInitScript({ content })
  let reached = 0
  let why = ""
  for (let visit = 0; visit < visits; visit++) {
    await page.goto(server.url.href, { waitUntil: "commit" })
    const waiting = page.evaluate(([term, limitMs]: [object, number]) => (globalThis as unknown as { __sb: { waitPrompt(term: object, limitMs: number): Promise<object> } }).__sb.waitPrompt(term, limitMs), [terminal, LIMIT_MS])
    if (await waiting.then(() => true, (error: Error) => void (why = error.message))) reached++
  }
  if (reached !== visits) bad++
  console.log(`${reached === visits ? "ok  " : "FAIL"} ${engine} ${browser.version()}: the prompt came in ${reached} of ${visits} visits`, why)
  await browser.close()
}
server.stop(true)
process.exit(bad)
