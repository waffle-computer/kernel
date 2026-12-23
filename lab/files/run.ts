/**
 * bun run.ts --page NAME [--engines chromium,firefox,webkit] [--out DIR] [--arg JSON] [--preload SO] [--quota-mib N] [--ballast FILE]
 * Bundles src/bench/NAME-page.ts with its Workers, opens it in each engine with a profile on disk,
 * calls `lab(arg)` in the page and saves what it returns. Engines run one after another. At the end, after a failure
 * and when it is stopped, it deletes what the page stored. A run that leaves something behind has failed.
 */
import { mkdirSync } from "node:fs"
import { mkdtemp, rm, unlink, writeFile } from "node:fs/promises"
import { cpus, loadavg } from "node:os"
import { join } from "node:path"
import { parseArgs } from "node:util"
import type { BrowserContext } from "playwright"
import { callLab, closeClean, type Engine, forgetCache, launch, limitChromium, openLab, type Removal, serveUnused } from "./lab-browser.ts"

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
    "quota-mib": { type: "string" },
    /** A file that takes room on the profile's disk until the page calls `makeRoom`. */
    ballast: { type: "string" },
  },
})
const page = values.page!
/** Firefox flushes in a process that may not look at other files, and so would not see `SYNC_HOLD`. */
const OPEN_FIREFOX = { MOZ_DISABLE_CONTENT_SANDBOX: "1" }
const quotaMiB = values["quota-mib"] ? Number(values["quota-mib"]) : undefined
const stop = Promise.withResolvers<never>()
stop.promise.catch(() => undefined)
let isStopped = false
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(signal, () => {
  isStopped = true
  stop.reject(new Error(`stopped by ${signal}`))
})
mkdirSync(values.out, { recursive: true })
/** Every row with `ok: false` in what a page answers, however deep. */
function wrongRows(value: unknown): object[] {
  if (typeof value !== "object" || value === null) return []
  if ("ok" in value && value.ok === false) return [value]
  return Object.values(value).flatMap(wrongRows)
}

let failed = false
for (const engine of values.engines.split(",") as Engine[]) {
  if (isStopped) break
  const profile = await mkdtemp(`${values.profiles}/rf-`)
  const hold = `${profile}/hold`
  const before = loadavg()[0]!
  const started = Date.now()
  let record: Record<string, unknown>
  let context: BrowserContext | undefined
  let server: Bun.Server<undefined> | undefined
  const start = (): Promise<BrowserContext> => launch(engine, profile, values.preload ? { LD_PRELOAD: values.preload, SYNC_LOG: `${profile}/sync.log`, SYNC_HOLD: hold, ...OPEN_FIREFOX } : {}, quotaMiB)
  try {
    context = await start()
    server = await serveUnused(page, context)
    const log: string[] = []
    const tab = await openLab(context, server.url.href, log)
    if (quotaMiB && engine === "chromium") await limitChromium(context, tab, server.url.origin, quotaMiB)
    if (values.ballast) await tab.exposeFunction("makeRoom", () => unlink(values.ballast!))
    if (values.preload) await tab.exposeFunction("holdFlushes", (isHeld: boolean) => (isHeld ? writeFile(hold, "") : unlink(hold)))
    if (process.platform === "linux") await tab.exposeFunction("forgetCache", () => forgetCache(profile))
    console.log(engine, "started")
    const result = await Promise.race([
      callLab<unknown>(tab, JSON.parse(values.arg)),
      stop.promise,
      Bun.sleep(Number(values["timeout-s"]) * 1000).then(() => Promise.reject(new Error(`timed out; log: ${log.join(" | ")}`))),
    ])
    record = { result, version: context.browser()?.version(), log }
    // A page reports a failed check as a row with `ok: false`.
    const wrong = wrongRows(result)
    failed ||= wrong.length > 0
    for (const each of wrong.slice(0, 5)) console.log(engine, "WRONG", JSON.stringify(each).slice(0, 1500))
  } catch (error) {
    failed = true
    record = { failed: String((error as Error).message ?? error).slice(0, 2000) }
  }
  const stored = context && server ? await closeClean(context, server.url.href, start).catch((error: Error): Removal => ({ removed: [], left: [`unknown: ${error.message}`] })) : undefined
  if (context && !server) await Promise.race([context.close(), Bun.sleep(15_000)])
  server?.stop(true)
  if (stored && stored.left.length > 0) {
    failed = true
    console.log(engine, "LEFT BEHIND", stored.left.join(" "))
  }
  if (values.preload) record.syncLog = await Bun.file(`${profile}/sync.log`).text().catch(() => "")
  await rm(profile, { recursive: true, force: true, maxRetries: 3 })
  const row = { page, engine, label: values.label, profiles: values.profiles, arg: JSON.parse(values.arg) as unknown, at: new Date().toISOString(), seconds: (Date.now() - started) / 1000, load1: { before, after: loadavg()[0] }, cores: cpus().length, stored, ...record }
  const file = join(values.out, `${page}${values.label ? `-${values.label}` : ""}-${engine}.json`)
  await Bun.write(file, `${JSON.stringify(row, null, 1)}\n`)
  console.log(engine, record.failed ? `FAILED ${record.failed as string}` : "ok", row.seconds, "s", file)
}
process.exit(failed ? 1 : 0)
