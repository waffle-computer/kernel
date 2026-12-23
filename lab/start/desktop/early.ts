/**
 * The smallest page that shows why a page of Waffle OS stayed at its boot screen while it was measured.
 * `entry.js` is the page's `<script type=module>`, so it runs when the whole page is there. `lazy.js` imports something from it.
 * Whoever imports `lazy.js` from the outside while the page is still coming in runs `entry.js` then, and it never runs again.
 * Usage: bun early.ts [VISITS]
 */
import { ENGINES, type Engine, PLAYWRIGHT } from "../../home/browsers.ts"

const HOLD_MS = 200
const FILES: Record<string, string> = {
  "/entry.js": `export const shared = 1; globalThis.found = document.querySelector("#screen") !== null`,
  "/lazy.js": `import { shared } from "./entry.js"; export const lazy = shared`,
}
const HEAD = `<!doctype html><title>early</title><link rel=modulepreload href=/lazy.js><script type=module src=/entry.js></script><!--${" ".repeat(4096)}-->`
const server = Bun.serve({
  port: 0, hostname: "127.0.0.1",
  fetch(request) {
    const file = FILES[new URL(request.url).pathname]
    if (file) return new Response(file, { headers: { "Content-Type": "text/javascript" } })
    const encoder = new TextEncoder()
    return new Response(new ReadableStream({
      async start(controller) {
        controller.enqueue(encoder.encode(HEAD))
        await Bun.sleep(HOLD_MS)
        controller.enqueue(encoder.encode("<body><p id=screen></p>"))
        controller.close()
      },
    }), { headers: { "Content-Type": "text/html" } })
  },
})

const visits = Number(process.argv[2] ?? 20)
const playwright = await import(PLAYWRIGHT)
let bad = 0
for (const engine of ["chromium", "firefox", "webkit"] satisfies Engine[]) {
  const browser = await playwright[engine].launch({ executablePath: ENGINES[engine] })
  const page = await browser.newPage()
  for (const outside of [true, false]) {
    let found = 0
    const states: string[] = []
    for (let visit = 0; visit < visits; visit++) {
      await page.goto(server.url.href, { waitUntil: "commit" })
      if (outside) await states.push(await page.evaluate(() => {
        const state = `${document.readyState}, ${document.body ? "body" : "no body"}`
        return import("/lazy.js" as string).then(() => state)
      }))
      await page.waitForFunction("globalThis.found !== undefined")
      if (await page.evaluate("globalThis.found")) found++
    }
    // Playwright lets Firefox look into this page only when it is complete, so an import from the outside comes too late to do harm there.
    if (!outside && found !== visits) bad++
    console.log(`${engine} ${browser.version()}, ${outside ? "lazy.js imported from the outside" : "left alone"}: the entry module found the page's body in ${found} of ${visits} visits`, Array.from(new Set(states)).join("; "))
  }
  await browser.close()
}
server.stop(true)
process.exit(bad)
