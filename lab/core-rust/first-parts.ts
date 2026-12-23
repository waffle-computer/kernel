/**
 * What the engine does during the first command of a page: how long it takes to compile modules and to make instances, with
 * both cores. One command for each page. Usage: bun first-parts.ts ENGINE OUT.jsonl PAGES DIRECTORY, as `first-commands.ts`.
 */
import { appendFileSync } from "node:fs"
import { loadavg } from "node:os"
import { type Engine, openLab } from "../combined/browsers.ts"
import type { Ahead, FirstLine } from "../combined/first-line.ts"
import { Core } from "../../packages/waffle/kernel/core/core.ts"
import { TYPESCRIPT } from "../../packages/waffle/kernel/core/load.ts"

const [engine, out, pages, directory] = process.argv.slice(2) as [Engine, string, string, string]
const CORES = [TYPESCRIPT, Core.RUST] as const
const COMMANDS = { clear: "clear", pipeline: "echo hello | cat | cat | wc -c" } as const
const PLAIN: Ahead = { compile: [], instance: [], restMs: 300, lines: 2 }
const SETTLE_MS = 700

async function onePage(core: string, name: keyof typeof COMMANDS, page: number): Promise<void> {
  const lab = await openLab(engine, { dist: `${directory}/dist`, programs: `${directory}/programs` })
  try {
    await lab.call("boot", { volume: "first", guests: [], core })
    const { out: ready } = await lab.call<{ out: string }>("sh", "echo READY")
    if (ready !== "READY\n") throw new Error(ready)
    await Bun.sleep(SETTLE_MS)
    const { linesMs, steps } = await lab.call<FirstLine>("firstLine", COMMANDS[name], PLAIN)
    appendFileSync(out, `${JSON.stringify({ engine, version: lab.version, core, name, page, load: loadavg()[0], linesMs, steps })}\n`)
  } finally {
    await Promise.race([lab.close(), Bun.sleep(5000)])
  }
}
let bad = 0
for (let page = 0; page < Number(pages); page++) {
  for (const name of Object.keys(COMMANDS) as (keyof typeof COMMANDS)[]) {
    for (const core of page % 2 ? CORES : CORES.toReversed()) {
      await onePage(core, name, page).catch((error: unknown) => {
        bad++
        console.log(engine, core, name, page, "FAILED", String(error).slice(0, 600))
      })
    }
  }
}
console.log(engine, "pages that failed:", bad)
process.exit(bad)
