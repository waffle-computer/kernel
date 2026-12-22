/**
 * bun run.ts --page NAME [--engines chromium,firefox,webkit] [--out DIR] [--arg JSON] [--preload SO] [--quota-mib N] [--ballast FILE]
 * Bundles src/bench/NAME-page.ts with its Workers, opens it in each engine with a profile on disk,
 * calls `lab(arg)` in the page and saves what it returns. Engines run one after another.
 */
import { mkdirSync } from "node:fs"
import { mkdtemp, rm, unlink } from "node:fs/promises"
import { cpus, loadavg } from "node:os"
import { join } from "node:path"
import { parseArgs } from "node:util"
import type { BrowserContext } from "playwright"
import { callLab, type Engine, launch, limitChromium, openLab, serve } from "./lab-browser.ts"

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
const quotaMiB = values["quota-mib"] ? Number(values["quota-mib"]) : undefined
const server = await serve(page)
mkdirSync(values.out, { recursive: true })
let failed = false
for (const engine of values.engines.split(",") as Engine[]) {
  const profile = await mkdtemp(`${values.profiles}/rf-`)
  const before = loadavg()[0]!
  const started = Date.now()
  let record: Record<string, unknown>
  let context: BrowserContext | undefined
  try {
    context = await launch(engine, profile, values.preload ? { LD_PRELOAD: values.preload, SYNC_LOG: `${profile}/sync.log` } : {}, quotaMiB)
    const log: string[] = []
    const tab = await openLab(context, server.url.href, log)
    if (quotaMiB && engine === "chromium") await limitChromium(context, tab, server.url.origin, quotaMiB)
    if (values.ballast) await tab.exposeFunction("makeRoom", () => unlink(values.ballast!))
    const result = await Promise.race([
      callLab<unknown>(tab, JSON.parse(values.arg)),
      Bun.sleep(Number(values["timeout-s"]) * 1000).then(() => Promise.reject(new Error(`timed out; log: ${log.join(" | ")}`))),
    ])
    record = { result, version: context.browser()?.version(), log }
    // A page reports a failed check as a row with `ok: false`.
    failed ||= JSON.stringify(result).includes('"ok":false')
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
