// Runs one lab page in one or more engines and stores its JSON.
// bun lab/pool/harness/run.ts <page dir> --out FILE [--engine chromium,firefox,webkit] [--param JSON] [--timeout s]
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs"
import { cpus, homedir, loadavg } from "node:os"
import { basename, dirname, join, resolve } from "node:path"
import { parseArgs } from "node:util"
import type { BrowserType } from "playwright"

const MAC = process.platform === "darwin"
/** A directory from freeze.ts. Then nothing is built here, and the repository is not needed. */
const FROZEN = process.env.LAB_FROZEN
const { chromium, firefox, webkit } = (await import(process.env.LAB_PLAYWRIGHT ?? "playwright")) as Record<string, BrowserType>
const BROWSERS = MAC ? join(homedir(), "Library/Caches/ms-playwright") : "/work/cache/ms-playwright"
const ENGINES = {
  chromium: {
    type: chromium,
    path: MAC
      ? `${BROWSERS}/chromium_headless_shell-1255/chrome-headless-shell-mac-arm64/chrome-headless-shell`
      : `${BROWSERS}/chromium_headless_shell-1260/chrome-headless-shell-linux64/chrome-headless-shell`,
    content: /--type=renderer/,
  },
  firefox: {
    type: firefox,
    path: MAC ? `${BROWSERS}/firefox-1572/firefox/Nightly.app/Contents/MacOS/firefox` : `${BROWSERS}/firefox-1572/firefox/firefox`,
    content: MAC ? /plugin-container.*(web|tab)/ : /-contentproc.*(web|tab)/,
  },
  webkit: { type: webkit, path: `${BROWSERS}/webkit-2388/pw_run.sh`, content: /WPEWebProcess|WebKitWebProcess|WebKit.WebContent/ },
} as const
type Engine = keyof typeof ENGINES

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    engine: { type: "string", default: "chromium,firefox,webkit" },
    out: { type: "string" },
    param: { type: "string", default: "{}" },
    /** A JSON list of parameters. Each gets a fresh browser. */
    cases: { type: "string" },
    timeout: { type: "string", default: "90" },
    parallel: { type: "boolean", default: false },
  },
})
const dir = resolve(positionals[0]!)
const isolation = {
  "Cross-Origin-Opener-Policy": "same-origin",
  "Cross-Origin-Embedder-Policy": "require-corp",
  "Cross-Origin-Resource-Policy": "same-origin",
  "Cache-Control": "no-store",
}

const files = new Map<string, Uint8Array | string>()
if (FROZEN) {
  const page = basename(dir)
  for (const name of ["page.js", "worker.js"]) files.set(`/${name}`, readFileSync(join(FROZEN, "pages", page, name)))
  for (const kind of ["wat", "companions", "programs"])
    for (const name of readdirSync(join(FROZEN, kind))) files.set(`/${kind}/${name}`, readFileSync(join(FROZEN, kind, name)))
} else {
  const { buildPage, buildShared } = await import("./build.ts")
  for (const [path, body] of [...(await buildPage(dir)), ...(await buildShared())]) files.set(path, body)
}

const server = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  fetch(request) {
    const { pathname } = new URL(request.url)
    const reply = (body: BodyInit, type: string) => new Response(body, { headers: { ...isolation, "content-type": type } })
    if (pathname === "/") return reply('<!doctype html><script type="module" src="/page.js"></script>', "text/html")
    const body = files.get(pathname)
    if (body === undefined) return new Response("no", { status: 404 })
    return reply(body as BodyInit, pathname.endsWith(".js") ? "text/javascript" : "application/wasm")
  },
})

/** The content process on macOS, which reports resident memory only. */
function macContentMemory(engine: Engine) {
  const list = Bun.spawnSync(["ps", "-axww", "-o", "pid=,rss=,command="]).stdout.toString()
  let best = { pssKiB: 0, privateKiB: 0, threads: 0, command: "" }
  for (const line of list.split("\n")) {
    const [, pid, rss, command] = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line) ?? []
    if (!command || !ENGINES[engine].content.test(command) || Number(rss) <= best.pssKiB) continue
    const threads = Bun.spawnSync(["ps", "-M", pid!]).stdout.toString().split("\n").length - 2
    best = { pssKiB: Number(rss), privateKiB: Number(rss), threads, command: command.slice(-80) }
  }
  return best
}

/** Every process below this one, so a browser's own children are found without its pid. */
function descendants(): Map<number, string> {
  const parents = new Map<number, number>()
  for (const name of readdirSync("/proc")) {
    if (!/^\d+$/.test(name)) continue
    try {
      const stat = readFileSync(`/proc/${name}/stat`, "utf8")
      parents.set(Number(name), Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]))
    } catch {}
  }
  const found = new Map<number, string>()
  const queue = [process.pid]
  while (queue.length > 0) {
    const pid = queue.pop()!
    for (const [child, parent] of parents) {
      if (parent !== pid || found.has(child)) continue
      let command = ""
      try {
        command = readFileSync(`/proc/${child}/cmdline`, "utf8").replaceAll("\0", " ")
      } catch {}
      found.set(child, command)
      queue.push(child)
    }
  }
  return found
}

/** PSS and thread count of the process that renders the page. */
function contentMemory(engine: Engine): { pssKiB: number; privateKiB: number; threads: number; command: string } {
  if (MAC) return macContentMemory(engine)
  let best = { pssKiB: 0, privateKiB: 0, threads: 0, command: "" }
  for (const [pid, command] of descendants()) {
    if (!ENGINES[engine].content.test(command)) continue
    try {
      const rollup = readFileSync(`/proc/${pid}/smaps_rollup`, "utf8")
      const field = (name: string) => Number(new RegExp(`^${name}:\\s+(\\d+)`, "m").exec(rollup)?.[1] ?? 0)
      const pssKiB = field("Pss")
      if (pssKiB <= best.pssKiB) continue
      const threads = readdirSync(`/proc/${pid}/task`).length
      const privateKiB = field("Private_Dirty") + field("Private_Clean")
      best = { pssKiB, privateKiB, threads, command: command.slice(0, 80) }
    } catch {}
  }
  return best
}

const machine = () => ({
  cpu: cpus()[0]!.model,
  threads: cpus().length,
  load: loadavg().map((value) => Number(value.toFixed(1))),
})

async function runEngine(engine: Engine, params: unknown) {
  const { type, path } = ENGINES[engine]
  const scratch = mkdtempSync(join(process.env.TMPDIR ?? "/work/tmp", "pl-"))
  const browser = await type!.launch({ executablePath: path, env: { ...process.env, TMPDIR: scratch } })
  const loadBefore = machine().load
  const started = Date.now()
  try {
    const page = await browser.newPage()
    const logs: string[] = []
    page.on("console", (message) => {
      logs.push(message.text())
      console.error(`[${engine}] ${message.text()}`)
    })
    page.on("pageerror", (error) => console.error(`[${engine}] pageerror ${error.stack ?? error}`))
    await page.exposeFunction("contentMemory", () => contentMemory(engine))
    await page.goto(server.url.href)
    await page.waitForFunction(() => "runBench" in globalThis)
    const result = await Promise.race([
      page.evaluate((input) => (globalThis as any).runBench(input), params),
      Bun.sleep(Number(values.timeout) * 1000).then(() => {
        throw new Error(`timed out after ${values.timeout} s\n${logs.slice(-20).join("\n")}`)
      }),
    ])
    return {
      engine,
      version: browser.version(),
      seconds: (Date.now() - started) / 1000,
      loadBefore,
      loadAfter: machine().load,
      result,
    }
  } catch (error) {
    return { engine, version: browser.version(), failed: String((error as Error).stack ?? error) }
  } finally {
    await browser.close()
    rmSync(scratch, { recursive: true, force: true })
  }
}

const engines = values.engine!.split(",") as Engine[]
const cases: unknown[] = values.cases ? JSON.parse(values.cases) : [JSON.parse(values.param!)]
const runs: Awaited<ReturnType<typeof runEngine>>[] = []
const git = () => Bun.spawnSync(["git", "-C", import.meta.dir, "rev-parse", "HEAD"]).stdout.toString().trim()
const record = {
  page: positionals[0],
  date: new Date().toISOString(),
  commit: FROZEN ? readFileSync(join(FROZEN, "commit.txt"), "utf8").trim() : git(),
  cases,
}
/** Saved after every case, so a run that is cut off keeps what it measured. */
async function save(complete: boolean): Promise<void> {
  if (!values.out) return
  mkdirSync(dirname(values.out), { recursive: true })
  await Bun.write(values.out, JSON.stringify({ ...record, complete, machine: { ...machine(), platform: process.platform }, runs }, null, 1))
}
async function runCases(engine: Engine): Promise<void> {
  for (const params of cases) {
    runs.push(await runEngine(engine, params))
    await save(false)
  }
}
if (values.parallel) await Promise.all(engines.map(runCases))
else for (const engine of engines) await runCases(engine)
server.stop(true)
await save(true)
const failed = runs.filter((run) => "failed" in run)
for (const run of failed) console.log(run.engine, "FAILED", (run as { failed: string }).failed)
for (const run of runs) if (!("failed" in run)) console.log(run.engine, JSON.stringify(run.result))
process.exit(failed.length ? 1 : 0)
