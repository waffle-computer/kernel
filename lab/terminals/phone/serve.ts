/** Serves the page to a simulator on the same Mac. When the page says where it is, the memory of its process is measured, and only then it goes on. Usage: bun serve.js PORT OUT SECONDS */
import { appendFileSync } from "node:fs"

const [port, out, seconds] = process.argv.slice(2) as [string, string, string]
const ISOLATED = { "Cross-Origin-Opener-Policy": "same-origin", "Cross-Origin-Embedder-Policy": "require-corp", "Cache-Control": "no-store" }
/** Without the headers of the others, so that the next page gets a process of its own. */
const REST = `<!doctype html><link rel=icon href=data:,>next…<script>setTimeout(() => location.replace("/"), 700)</script>`
const PAGE = `<!doctype html><meta name=viewport content="width=device-width"><link rel=icon href=data:,><body><script type=module src=/app.js></script>`
const read = (...command: string[]): string => (Bun.which(command[0]!) ? Bun.spawnSync(command, { stderr: "ignore" }).stdout.toString() : "")

/** What the system counts as the memory of each simulated page process. */
function measured(): { pid: number; footprint: string; parts: string }[] {
  const pages = read("ps", "-axo", "pid=,command=").split("\n").filter((line) => /CoreSimulator.*com\.apple\.WebKit\.WebContent/.test(line)).map((line) => Number.parseInt(line))
  return pages.map((pid) => {
    const parts = read("footprint", String(pid))
    return { pid, footprint: /Footprint:\s+([\d.]+ \w+)/.exec(parts)?.[1] ?? "", parts }
  })
}
const done = Promise.withResolvers<void>()
const server = Bun.serve({
  port: Number(port),
  hostname: "127.0.0.1",
  async fetch(request) {
    const { pathname } = new URL(request.url)
    if (request.method === "POST") {
      const message = (await request.json()) as { plan: string; what: string }
      const memory = measured()
      appendFileSync(out, `${JSON.stringify({ at: new Date().toISOString(), load: read("sysctl", "-n", "vm.loadavg").trim(), ...message, memory })}\n`)
      console.log(message.plan, message.what, memory.map(({ pid, footprint }) => `${pid}: ${footprint}`).join(", "))
      if (message.what === "done") done.resolve()
      return new Response("kept")
    }
    if (pathname === "/rest") return new Response(REST, { headers: { "content-type": "text/html", "Cache-Control": "no-store" } })
    if (pathname === "/") return new Response(PAGE, { headers: { ...ISOLATED, "content-type": "text/html" } })
    const file = Bun.file(`${import.meta.dir}${pathname}`)
    if (pathname.includes("..") || !(await file.exists())) return new Response("", { status: 404 })
    return new Response(file, { headers: ISOLATED })
  },
})
console.log(`READY ${server.url.href}`)
await Promise.race([done.promise, Bun.sleep(Number(seconds) * 1000)])
server.stop(true)
console.log("ENDED")
process.exit(0)
