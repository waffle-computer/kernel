/**
 * What a built Waffle OS asks the network for before its prompt, in what order, over the same slow line as the other pages.
 * `ahead` is the same page with every script and program named in its HTML.
 * Usage: bun os.ts ENGINE DIST OUT.jsonl [ROUNDS] [LINE]
 */
import { appendFileSync } from "node:fs"
import { mkdtemp, rm } from "node:fs/promises"
import { loadavg } from "node:os"
import { gzipSync } from "node:zlib"
import { ENGINES, type Engine, PLAYWRIGHT } from "../home/browsers.ts"
import { LINES, Shaper } from "./shape.ts"

const HARNESS = process.env.LAB_HARNESS ?? "/work/reports/waffle-speed/harness-scoreboard"
/** The release that the built page names. */
const RELEASE = process.env.LAB_OS_RELEASE ?? "programs-v0.0.42"
const RELEASE_URL = `https://packages.waffleos.dev/v1/program-releases/${RELEASE}/`
const MIRROR = `${process.env.LAB_MIRROR ?? `${HARNESS}/.cache/programs`}/${RELEASE}`
const HEADERS = { "Cross-Origin-Opener-Policy": "same-origin", "Cross-Origin-Embedder-Policy": "require-corp", "Cross-Origin-Resource-Policy": "same-origin" }
/** These are compressed already. */
const PACKED = /\.(tgz|gz|br|woff2|png|webp|avif|jpg)$/
const PROMPT_LIMIT_MS = Number(process.env.LAB_LIMIT_MS ?? 90_000)
/** Only this way, after one session of each. */
const ONLY = process.env.LAB_ONLY
/** How long a script may take when a page without a prompt loads it once more. */
const AGAIN_MS = 3000
const QUIET_MS = 2500

const [engine, dist, out, rounds = "3", lineName = "lte"] = process.argv.slice(2) as [Engine, string, string, string?, string?]
const shaper = new Shaper(LINES[lineName]!)
interface Served { readonly type: string; readonly raw: number; readonly body: Uint8Array<ArrayBuffer>; readonly zipped: boolean }
const files = new Map<string, () => Promise<Served>>()
const once = <T>(make: () => Promise<T>): (() => Promise<T>) => {
  let made: Promise<T> | undefined
  return () => (made ??= make())
}
const served = (type: string, bytes: Uint8Array<ArrayBuffer>, path: string): Served => {
  const zipped = !PACKED.test(path)
  return { type, raw: bytes.length, zipped, body: zipped ? new Uint8Array(gzipSync(bytes, { level: 9 })) : bytes }
}
let front = 0
for (const path of new Bun.Glob("**/*").scanSync(dist)) {
  const file = Bun.file(`${dist}/${path}`)
  files.set(`/${path}`, once(async () => {
    const isScript = /\.m?js$/.test(path)
    const text = isScript ? (await file.text()).replaceAll(RELEASE_URL, `http://127.0.0.1:${front}/__programs/`) : undefined
    return served(file.type, text === undefined ? new Uint8Array(await file.arrayBuffer()) : new TextEncoder().encode(text), path)
  }))
}
for (const name of new Bun.Glob("*").scanSync(MIRROR)) {
  files.set(`/__programs/${name}`, once(async () => served(name.endsWith(".wasm") ? "application/wasm" : "application/octet-stream", new Uint8Array(await Bun.file(`${MIRROR}/${name}`).arrayBuffer()), name)))
}
interface Request { readonly path: string; readonly bytes: number; readonly raw: number; readonly at: number }
let log: Request[] = []
let began = 0
const server = Bun.serve({
  port: 0, hostname: "127.0.0.1", idleTimeout: 0,
  async fetch(request) {
    const { pathname } = new URL(request.url)
    const at = performance.now() - began
    const path = pathname === "/" ? "/index.html" : pathname
    const file = await files.get(path)?.()
    if (!file) console.log("missing", path)
    if (!file) return new Response("", { status: 404, headers: HEADERS })
    log.push({ path, bytes: file.body.length, raw: file.raw, at })
    const kept = path === "/index.html" ? "no-cache" : "public, max-age=31536000, immutable"
    return new Response(file.body, { headers: { ...HEADERS, "Content-Type": file.type, "Cache-Control": kept, ...(file.zipped && { "Content-Encoding": "gzip" }) } })
  },
})
// Compressing takes longer than sending, so everything small is ready before the first visit.
front = await shaper.front(server.port!)
await Promise.all(Array.from(files.values(), (file) => file()))

/** Runs in the page. The time at which the console shows a prompt. */
const untilPrompt = async (limitMs: number): Promise<number> => {
  const end = performance.now() + limitMs
  let lines: (() => string[]) | undefined
  while (performance.now() < end) {
    const url = performance.getEntriesByType("resource").find(({ name }) => /\/assets\/desktop-.*\.js$/.test(name))?.name
    // The desktop's module depends on the page's entry module, which must not run before the page is there.
    if (url && document.querySelector<HTMLElement>("#bootloader")?.hidden) lines ??= ((await import(url)) as { visibleLines(): string[] }).visibleLines
    if (lines && /~ \$$/.test(lines().map((line) => line.trimEnd()).join("\n").trimEnd())) return performance.now()
    await new Promise((resolve) => setTimeout(resolve, 4))
  }
  throw new Error("no prompt")
}
/** Runs in a page that shows no prompt: how far it came, what it shows, which Web Locks are held, and which scripts never load. */
const whatIsLeft = async (limitMs: number): Promise<object> => {
  const { held, pending } = await navigator.locks.query()
  const scripts = performance.getEntriesByType("resource").filter(({ name }) => /\.m?js$/.test(name)) as PerformanceResourceTiming[]
  const never = async (what: Promise<unknown>): Promise<boolean> => (await Promise.race([what.catch(String), new Promise((resolve) => setTimeout(resolve, limitMs, "late"))])) === "late"
  const stuck = await Promise.all(scripts.map(async ({ name, initiatorType, responseEnd, transferSize }) => ({
    name: new URL(name).pathname, initiatorType, responseEnd, transferSize,
    importHangs: await never(import(name)), fetchHangs: await never(fetch(name).then((answer) => answer.text())),
  })))
  const named = Array.from(document.querySelectorAll<HTMLLinkElement>("link[rel=modulepreload]"), ({ href }) => new URL(href).pathname)
  return {
    marks: performance.getEntriesByType("mark").map(({ name, startTime }) => `${name} ${startTime.toFixed(0)}`),
    text: document.body.innerText.trim().slice(0, 600), held: held?.map(({ name }) => name), pending: pending?.map(({ name }) => name),
    stuck: stuck.filter(({ importHangs, fetchHangs }) => importHangs || fetchHangs), scripts: scripts.length,
    namedOnly: named.filter((path) => !scripts.some(({ name }) => new URL(name).pathname === path)),
  }
}
/** What the page can name ahead without a change of its code, found by an earlier visit. */
const hintOf = (path: string): string => (/\.m?js$/.test(path) ? `<link rel=modulepreload crossorigin href=${path}>` : `<link rel=preload as=fetch crossorigin href=${path}>`)
let hints = ""
const page = await files.get("/index.html")!()
const original = new TextDecoder().decode(new Uint8Array(await Bun.file(`${dist}/index.html`).arrayBuffer()))
files.set("/index.html", async () => (hints ? served(page.type, new TextEncoder().encode(original.replace("<head>", `<head>${hints}`)), "/index.html") : page))

const playwright = await import(PLAYWRIGHT)
let bad = 0
async function session(way: "plain" | "ahead", round: number): Promise<readonly Request[]> {
  const profile = await mkdtemp(`${process.env.LAB_SCRATCH ?? "/work/tmp"}/so-`)
  const context = await playwright[engine].launchPersistentContext(profile, { headless: true, executablePath: ENGINES[engine], viewport: { width: 1280, height: 800 }, ...(engine === "firefox" && { firefoxUserPrefs: { "javascript.options.asyncstack": false } }) })
  const row: Record<string, unknown> = { at: new Date().toISOString(), engine, dist, line: lineName, way, round, load: loadavg()[0] }
  let cold: readonly Request[] = []
  const said: string[] = []
  const tab = context.pages()[0] ?? (await context.newPage())
  tab.on("console", (message: { text(): string }) => said.push(message.text().slice(0, 300)))
  tab.on("pageerror", (error: Error) => said.push(String(error).slice(0, 300)))
  try {
    for (const visit of ["cold", "warm"]) {
      await shaper.quiet()
      log = []
      began = performance.now()
      await tab.goto(`http://127.0.0.1:${front}/?shell=console`, { waitUntil: "commit" })
      const promptMs = (await tab.evaluate(untilPrompt, PROMPT_LIMIT_MS)) as number
      const before = log.slice()
      if (visit === "cold") cold = before
      await Bun.sleep(QUIET_MS)
      row[visit] = { promptMs, before, after: log.slice(before.length) }
      console.log(engine, way, round, visit, "prompt", promptMs.toFixed(0), "ms", before.length, "requests, the last at", before.at(-1)?.at.toFixed(0), before.reduce((sum, { bytes }) => sum + bytes, 0), "bytes")
      await tab.goto("about:blank")
    }
  } catch (error) {
    bad++
    row.failed = String(error)
    const left = await tab.evaluate(whatIsLeft, AGAIN_MS).catch(String)
    Object.assign(row, { said, left, seen: log })
    console.log(engine, way, "FAILED", String(error).slice(0, 200), JSON.stringify({ left, said, requests: log.length }).slice(0, 3000))
  }
  await Promise.race([context.close().catch(() => undefined), Bun.sleep(8000)])
  await rm(profile, { recursive: true, force: true, maxRetries: 5 })
  appendFileSync(out, `${JSON.stringify(row)}\n`)
  return cold
}
for (let round = 0; round < Number(rounds); round++) {
  if (ONLY && round > 0) {
    if (ONLY === "plain") hints = ""
    await session(ONLY as "plain" | "ahead", round)
    continue
  }
  hints = ""
  const cold = await session("plain", round)
  hints = Array.from(new Set(cold.map(({ path }) => path))).filter((path) => /\.(m?js|wasm)$/.test(path)).map(hintOf).join("")
  await session("ahead", round)
}
shaper.stop()
void server.stop(true)
process.exit(bad)
