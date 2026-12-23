/**
 * Where the time of a page's first command goes, with both cores and with the engine set in several ways. One command for
 * each page. Usage: bun first-marks.ts ENGINE OUT.jsonl PAGES DIRECTORY VARIANT[,VARIANT...], see `VARIANTS`.
 * With `-told` WebKit itself says when it collects garbage and makes memories, and that comes out in the log.
 */
import { appendFileSync } from "node:fs"
import { loadavg } from "node:os"
import { type Engine, openLab } from "../combined/browsers.ts"
import { Core } from "./core.ts"
import { TYPESCRIPT } from "./load.ts"
import type { Marked } from "./marks.ts"

const [engine, out, pages, directory, chosen] = process.argv.slice(2) as [Engine, string, string, string, string]
interface Variant { readonly core: string; readonly env?: Readonly<Record<string, string>> }
/** WebKit asks for a garbage collection when a process has half as many fast Wasm memories as this. */
const MANY = { JSC_maxNumWasmFastMemories: "64" }
const TOLD = { JSC_logGC: "1", JSC_logWasmMemory: "1" }
const VARIANTS: Readonly<Record<string, Variant>> = {
  typescript: { core: TYPESCRIPT },
  rust: { core: Core.RUST },
  "typescript-many": { core: TYPESCRIPT, env: MANY },
  "rust-many": { core: Core.RUST, env: MANY },
  "typescript-told": { core: TYPESCRIPT, env: TOLD },
  "rust-told": { core: Core.RUST, env: TOLD },
}
const SETTLE_MS = 700
/** Playwright reads this when it is loaded, which `openLab` does. */
if (chosen.includes("-told")) process.env.DEBUG = "pw:browser"

async function onePage(name: string, page: number): Promise<void> {
  const { core, env = {} } = VARIANTS[name]!
  Object.assign(process.env, env)
  const lab = await openLab(engine, { dist: `${directory}/dist`, programs: `${directory}/programs` })
  for (const key of Object.keys(env)) delete process.env[key]
  try {
    const bootMs = await lab.call<number>("boot", { volume: "first", guests: [], core })
    const { out: ready } = await lab.call<{ out: string }>("sh", "echo READY")
    if (ready !== "READY\n") throw new Error(ready)
    await Bun.sleep(SETTLE_MS)
    const marked = await lab.call<Marked>("firstMarks", "clear")
    appendFileSync(out, `${JSON.stringify({ engine, name, page, load: loadavg()[0], bootMs, ...marked })}\n`)
  } finally {
    await Promise.race([lab.close(), Bun.sleep(5000)])
  }
}
const names = chosen.split(",")
let bad = 0
for (let page = 0; page < Number(pages); page++) {
  for (let i = 0; i < names.length; i++) {
    const name = names[(page + i) % names.length]!
    console.log("PAGE", name, page, new Date().toISOString())
    await onePage(name, page).catch((error: unknown) => {
      bad++
      console.log(engine, name, page, "FAILED", String(error).slice(0, 600))
    })
  }
}
console.log(engine, "pages that failed:", bad)
process.exit(bad)
