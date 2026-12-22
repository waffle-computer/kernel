/**
 * bun run.ts --page NAME [--engines chromium,firefox,webkit] [--out DIR] [--arg JSON] [--preload SO]
 * Bundles src/bench/NAME-page.ts with its Workers, opens it in each engine with a profile on disk,
 * calls `lab(arg)` in the page and saves what it returns. Engines run one after another.
 */
import { mkdirSync } from "node:fs"
import { mkdtemp, readdir, rm } from "node:fs/promises"
import { cpus, loadavg } from "node:os"
import { basename, join } from "node:path"
import { parseArgs } from "node:util"

const { values } = parseArgs({
  options: {
    page: { type: "string" },
    engines: { type: "string", default: "chromium,firefox,webkit" },
    out: { type: "string", default: "/work/reports/waffle-kernel/process-redesign/files/raw" },
    arg: { type: "string", default: "{}" },
    label: { type: "string", default: "" },
    preload: { type: "string" },
    /** Where the browser profile, and so OPFS, is. A RAM disk shows what the engine itself costs. */
    profiles: { type: "string", default: process.env.TMPDIR ?? "/work/tmp" },
    "timeout-s": { type: "string", default: "120" },
  },
})
const page = values.page!
const BROWSERS = process.env.PLAYWRIGHT_BROWSERS_PATH ?? "/work/cache/ms-playwright"
const PROGRAMS = "/work/reports/waffle-speed/harness-scoreboard/.cache/programs/programs-v0.0.43"
const pw = await import("playwright")
const ENGINES = {
  chromium: { type: pw.chromium, path: `${BROWSERS}/chromium_headless_shell-1260/chrome-headless-shell-linux64/chrome-headless-shell` },
  firefox: { type: pw.firefox, path: `${BROWSERS}/firefox-1572/firefox/firefox` },
  webkit: { type: pw.webkit, path: `${BROWSERS}/webkit-2388/pw_run.sh` },
} as const

const bench = join(import.meta.dir, "src/bench")
const sources = (await readdir(bench)).filter((f) => f === `${page}-page.ts` || (f.endsWith("-worker.ts") && (f.startsWith(`${page}-`) || f.startsWith("lab-"))))
const built = await Bun.build({ entrypoints: sources.map((f) => join(bench, f)), target: "browser", format: "esm", minify: true })
if (!built.success) throw new AggregateError(built.logs, "bundle")
const scripts = new Map(await Promise.all(built.outputs.map(async (o) => [`/${basename(o.path)}`, new Uint8Array(await o.arrayBuffer())] as const)))
const HEADERS = { "Cross-Origin-Opener-Policy": "same-origin", "Cross-Origin-Embedder-Policy": "require-corp", "Cross-Origin-Resource-Policy": "same-origin" }
const server = Bun.serve({
  port: 0, hostname: "127.0.0.1",
  fetch(request) {
    const path = new URL(request.url).pathname
    if (path === "/") return new Response(`<!doctype html><title>lab</title><script type="module" src="/${page}-page.js"></script>`, { headers: { ...HEADERS, "content-type": "text/html" } })
    const script = scripts.get(path)
    if (script) return new Response(script, { headers: { ...HEADERS, "content-type": "text/javascript" } })
    if (/^\/[a-z0-9]+\.wasm$/.test(path)) return new Response(Bun.file(PROGRAMS + path), { headers: { ...HEADERS, "content-type": "application/wasm" } })
    return new Response("", { status: 404, headers: HEADERS })
  },
})
mkdirSync(values.out, { recursive: true })
let failed = false
for (const engine of values.engines.split(",") as (keyof typeof ENGINES)[]) {
  const profile = await mkdtemp(`${values.profiles}/rf-`)
  const before = loadavg()[0]!
  const started = Date.now()
  let record: Record<string, unknown>
  let context: Awaited<ReturnType<(typeof pw.chromium)["launchPersistentContext"]>> | undefined
  try {
    const { type, path } = ENGINES[engine]
    const env = { ...process.env, ...(values.preload ? { LD_PRELOAD: values.preload, SYNC_LOG: `${profile}/sync.log` } : {}) } as Record<string, string>
    // On the Mac the cached engines are the ones this Playwright asks for.
    context = await type.launchPersistentContext(profile, { headless: true, ...(process.platform === "linux" ? { executablePath: path } : {}), env, timeout: 60_000 })
    const tab = context.pages()[0] ?? (await context.newPage())
    const log: string[] = []
    tab.on("console", (m) => { if (log.length < 50) log.push(m.text().slice(0, 500)) })
    tab.on("pageerror", (e) => log.push(`pageerror ${e.message}`))
    await tab.goto(server.url.href)
    await tab.waitForFunction("typeof lab === 'function'", undefined, { timeout: 20_000 })
    const result = await Promise.race([
      tab.evaluate((arg) => (globalThis as unknown as { lab: (a: unknown) => Promise<unknown> }).lab(arg), JSON.parse(values.arg) as unknown),
      Bun.sleep(Number(values["timeout-s"]) * 1000).then(() => Promise.reject(new Error(`timed out; log: ${log.join(" | ")}`))),
    ])
    record = { result, version: context.browser()?.version(), log }
  } catch (error) {
    failed = true
    record = { failed: String((error as Error).message ?? error).slice(0, 2000) }
  } finally {
    if (context) await Promise.race([context.close(), Bun.sleep(15_000)])
  }
  if (values.preload) record.syncLog = await Bun.file(`${profile}/sync.log`).text().catch(() => "")
  await rm(profile, { recursive: true, force: true, maxRetries: 3 })
  const row = { page, engine, label: values.label, profiles: values.profiles, arg: JSON.parse(values.arg) as unknown, at: new Date().toISOString(), seconds: (Date.now() - started) / 1000, load1: { before, after: loadavg()[0] }, cores: cpus().length, ...record }
  const file = join(values.out, `${page}${values.label ? `-${values.label}` : ""}-${engine}.json`)
  await Bun.write(file, `${JSON.stringify(row, null, 1)}\n`)
  console.log(engine, record.failed ? `FAILED ${record.failed as string}` : "ok", row.seconds, "s", file)
}
server.stop(true)
process.exit(failed ? 1 : 0)
