/**
 * How often a page of Waffle OS stays at its boot screen, and what such a page looks like.
 * Many short sessions side by side. A visit counts as good once the page's own code has hidden the boot screen.
 * Usage: bun stuck.ts OUT.jsonl CASE,... SESSIONS SIDE_BY_SIDE
 * A case is a folder of LAB_OS_DISTS. `NAME+peek` also imports the desktop's module from the outside as soon as its file is there, as
 * `os-board.ts` did until 23 December. That runs the page's entry module, on which the desktop's depends, perhaps before there is a body.
 * `NAME+after` imports it once the page has hidden its boot screen.
 */
import { appendFileSync, mkdirSync } from "node:fs"
import { mkdtemp, rm } from "node:fs/promises"
import { loadavg } from "node:os"
import { ENGINES, type Engine, PLAYWRIGHT } from "../../home/browsers.ts"

const DISTS = process.env.LAB_OS_DISTS ?? "/work/cache/waffle-redesign/start/os"
const SCRATCH = process.env.LAB_SCRATCH ?? "/work/tmp"
const ENGINE = (process.env.LAB_ENGINE ?? "chromium") as Engine
/** The server sends the page's head, waits this long, and sends the rest. */
const HOLD_MS = Number(process.env.LAB_HOLD_MS ?? 0)
const HEAD_END = '<link rel="stylesheet"'
const ARGS = process.env.LAB_ARGS?.split(" ") ?? ["--enable-gpu", "--ignore-gpu-blocklist"]
/** A folder that gets Chromium's network log and a trace for every session with a stuck visit. */
const TRACES = process.env.LAB_TRACES
const TRACED = ["blink", "blink.user_timing", "blink.resource", "loading", "devtools.timeline", "v8", "toplevel", "disabled-by-default-network", "disabled-by-default-loading"]
const Visit = { Cold: "cold", Again: "again", Reload: "reload" } as const
type Visit = (typeof Visit)[keyof typeof Visit]
const VISITS = (process.env.LAB_VISITS?.split(",") ?? [Visit.Cold, Visit.Again, Visit.Again, Visit.Reload, Visit.Reload, Visit.Again, Visit.Reload]) as Visit[]
const PAUSE_MS = Number(process.env.LAB_PAUSE_MS ?? 500)
const LIMIT_MS = 6000
/** How long a visit goes on after its desktop's code has run. */
const DWELL_MS = Number(process.env.LAB_DWELL_MS ?? 1500)
const WATCH = process.env.LAB_WATCH !== "off"
const PEEK = "+peek"
const AFTER = "+after"
const HEADERS = { "Cross-Origin-Opener-Policy": "same-origin", "Cross-Origin-Embedder-Policy": "require-corp", "Cross-Origin-Resource-Policy": "same-origin" }

const [out, list, sessions, beside] = process.argv.slice(2) as [string, string, string, string]

function held(html: string): ReadableStream<Uint8Array> {
  const at = html.indexOf(HEAD_END)
  if (at < 0) throw new Error("The page has no stylesheet to hold back.")
  const encoder = new TextEncoder()
  return new ReadableStream({
    async start(controller) {
      controller.enqueue(encoder.encode(html.slice(0, at)))
      await Bun.sleep(HOLD_MS)
      controller.enqueue(encoder.encode(html.slice(at)))
      controller.close()
    },
  })
}

async function site(name: string): Promise<string> {
  const files = new Map<string, { type: string; body: ArrayBuffer }>()
  for (const path of new Bun.Glob("**/*").scanSync(`${DISTS}/${name}`)) {
    if (/\.(br|gz)$/.test(path)) continue
    const file = Bun.file(`${DISTS}/${name}/${path}`)
    files.set(`/${path}`, { type: file.type, body: await file.arrayBuffer() })
  }
  const server = Bun.serve({
    port: 0, hostname: "127.0.0.1", idleTimeout: 0,
    fetch(request) {
      const { pathname } = new URL(request.url)
      const file = files.get(pathname === "/" ? "/index.html" : pathname)
      if (!file) return new Response("Not found", { status: 404, headers: HEADERS })
      const body = HOLD_MS > 0 && file.type.startsWith("text/html") ? held(new TextDecoder().decode(file.body)) : file.body
      return new Response(body, { headers: { ...HEADERS, "Content-Type": file.type, "Cache-Control": pathname.startsWith("/assets/") ? "public, max-age=31536000, immutable" : "no-cache" } })
    },
  })
  return `http://127.0.0.1:${server.port}/`
}

/** Runs before the page's own scripts: which links said that they loaded or failed, and when they were put in the page. */
const watchLinks = (): void => {
  const heard: [string, string, string, number][] = []
  Object.assign(globalThis, { heard })
  // The page says this when its entry module runs.
  addEventListener("waffle:main", () => Object.assign(globalThis, { bodyWhenRun: document.querySelector("#bootloader") !== null }))
  const note = (what: string, target: EventTarget | Node | null): void => {
    if (target instanceof HTMLLinkElement) heard.push([what, target.rel, target.href.slice(target.href.lastIndexOf("/") + 1), performance.now()])
  }
  for (const type of ["load", "error"]) addEventListener(type, ({ target }) => note(type, target), { capture: true })
  new MutationObserver((records) => {
    for (const { addedNodes } of records) for (const node of addedNodes) note("added", node)
  }).observe(document, { childList: true, subtree: true })
}

interface Seen { readonly ms: number; readonly stuck?: unknown }
/** Runs in the page: wait until the page's own code has hidden the boot screen, and look around when it does not. */
const untilDesktop = async ({ limitMs, peek, after }: { limitMs: number; peek: boolean; after: boolean }): Promise<Seen> => {
  const end = performance.now() + limitMs
  const found = { asked: 0, came: 0, failed: "" }
  const ask = async (): Promise<void> => {
    const url = performance.getEntriesByType("resource").find(({ name }) => /\/assets\/desktop-.*\.js$/.test(name))?.name
    if (!url || found.asked) return
    found.asked = performance.now()
    await import(url).then(() => (found.came = performance.now()), (error: unknown) => (found.failed = String(error)))
  }
  while (performance.now() < end) {
    if (peek) void ask()
    if (document.querySelector<HTMLElement>("#bootloader")?.hidden) {
      const ms = performance.now()
      if (after) await ask()
      return { ms }
    }
    await new Promise((resolve) => setTimeout(resolve, 4))
  }
  const navigation = performance.getEntriesByType("navigation")[0] as PerformanceNavigationTiming
  const resources = (performance.getEntriesByType("resource") as PerformanceResourceTiming[]).map(({ name, initiatorType, startTime, responseEnd, transferSize }) => [name.slice(name.lastIndexOf("/") + 1), initiatorType, startTime, responseEnd, transferSize])
  const answers: Record<string, string> = {}
  const scripts = new Set(Array.from(document.querySelectorAll<HTMLLinkElement>("link[rel=modulepreload]"), ({ href }) => href))
  const before = { state: document.readyState, bodyWhenRun: (globalThis as { bodyWhenRun?: boolean }).bodyWhenRun, marks: performance.getEntriesByType("mark").map(({ name, startTime }) => [name, startTime]), sheets: document.styleSheets.length, body: document.body?.childElementCount, links: Array.from(document.querySelectorAll<HTMLLinkElement>("link[rel=stylesheet]"), ({ href, sheet, disabled }) => [href.slice(href.lastIndexOf("/") + 1), sheet !== null, disabled]), heard: (globalThis as { heard?: unknown[] }).heard?.filter((entry) => (entry as string[])[1] === "stylesheet") }
  await Promise.all(Array.from(scripts, async (url) => {
    const late = new Promise<string>((resolve) => setTimeout(resolve, 1500, "waits"))
    answers[url.slice(url.lastIndexOf("/") + 1)] = await Promise.race([import(url).then(() => "came", String), late])
  }))
  const later = performance.getEntriesByType("mark").map(({ name }) => name)
  return { ms: Number.NaN, stuck: { ...before, found, navigation: navigation.toJSON(), resources, answers, later } }
}

interface Page { goto(url: string, options: object): Promise<unknown>; reload(options: object): Promise<unknown>; evaluate<T, A>(work: (arg: A) => T, arg: A): Promise<Awaited<T>> }
interface Cdp { send(method: string, options?: object): Promise<{ stream?: string; data?: string; eof?: boolean; base64Encoded?: boolean }>; once(name: string, work: (event: { stream: string }) => void): void }
const COMMIT = { waitUntil: "commit" }
const playwright = await import(PLAYWRIGHT)

async function trace(session: Cdp): Promise<(path?: string) => Promise<void>> {
  await session.send("Tracing.start", { transferMode: "ReturnAsStream", traceConfig: { recordMode: "recordAsMuchAsPossible", includedCategories: TRACED } })
  return async (path) => {
    const done = new Promise<{ stream: string }>((resolve) => session.once("Tracing.tracingComplete", resolve))
    await session.send("Tracing.end")
    const { stream } = await done
    if (!path) return void (await session.send("IO.close", { handle: stream }))
    const parts: string[] = []
    for (;;) {
      const { data = "", eof, base64Encoded } = await session.send("IO.read", { handle: stream, size: 1 << 20 })
      parts.push(base64Encoded ? Buffer.from(data, "base64").toString() : data)
      if (eof) break
    }
    await Bun.write(path, parts.join(""))
  }
}

async function open(page: Page, url: string, visit: Visit): Promise<void> {
  if (visit === Visit.Reload) return void (await page.reload(COMMIT))
  await page.goto("about:blank", COMMIT)
  await Bun.sleep(PAUSE_MS)
  await page.goto(url, COMMIT)
}

interface Tally { visits: number; stuck: number; sessions: number }
const tallies: Record<string, Tally> = {}
async function session(name: string, url: string, number: number): Promise<void> {
  const profile = await mkdtemp(`${SCRATCH}/start-stuck-`)
  const log = `${profile}/net.json`
  const context = await playwright[ENGINE].launchPersistentContext(profile, {
    headless: true, executablePath: ENGINES[ENGINE], viewport: { width: 1280, height: 800 },
    ...(ENGINE === "chromium" && { args: TRACES ? ARGS.concat(`--log-net-log=${log}`) : ARGS }),
  })
  const tally = (tallies[name] ??= { visits: 0, stuck: 0, sessions: 0 })
  tally.sessions++
  if (WATCH) await context.addInitScript(watchLinks)
  const page: Page = context.pages()[0] ?? (await context.newPage())
  let bad: string | undefined
  try {
    for (const [index, visit] of VISITS.entries()) {
      const stop = TRACES ? await trace(await context.newCDPSession(page)) : undefined
      await open(page, url, visit)
      const seen = await page.evaluate(untilDesktop, { limitMs: LIMIT_MS, peek: name.endsWith(PEEK), after: name.endsWith(AFTER) })
      tally.visits++
      if (seen.stuck) bad = `${name}-${number}-${index}-${visit}`
      await stop?.(bad && `${TRACES}/${bad}.json`)
      if (!bad) {
        await Bun.sleep(DWELL_MS)
        continue
      }
      tally.stuck++
      appendFileSync(out, `${JSON.stringify({ name, number, index, visit, load: loadavg()[0], version: context.browser()?.version(), ...seen })}\n`)
      break
    }
  } catch (error) {
    console.log(name, number, "broke:", String(error).slice(0, 300))
  }
  await Promise.race([context.close().catch(() => undefined), Bun.sleep(8000)])
  if (bad && TRACES) await Bun.write(`${TRACES}/${bad}.net.json`, Bun.file(log))
  await rm(profile, { recursive: true, force: true, maxRetries: 5 })
}

if (TRACES) mkdirSync(TRACES, { recursive: true })
const names = list.split(",")
const urls = new Map<string, string>()
for (const name of names) urls.set(name, await site(name.replace(PEEK, "").replace(AFTER, "")))
let next = 0
const total = Number(sessions) * names.length
const started = performance.now()
await Promise.all(Array.from({ length: Number(beside) }, async () => {
  while (next < total) {
    const number = next++
    const name = names[number % names.length]!
    await session(name, urls.get(name)!, number)
  }
}))
for (const [name, { visits, stuck, sessions: count }] of Object.entries(tallies)) console.log(`${name}: ${stuck} stuck in ${count} sessions, ${visits} visits`)
console.log(`${((performance.now() - started) / 1000).toFixed(0)} s, load ${loadavg()[0]!.toFixed(0)}`)
process.exit(0)
