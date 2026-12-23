/**
 * The first commands of a page, typed at a prompt, each on its own: `clear`, a short pipeline, `cp -r` of 200 files. Every page
 * is a new browser with an empty disk, and has the settings that every page gets.
 * Usage: bun first-commands.ts ENGINE OUT.jsonl PAGES DIRECTORY [ready], where `../combined/freeze.ts` has built the directory.
 * With `ready` the programs are fetched and compiled before the first command, so that less of its time is the engine's.
 */
import { appendFileSync } from "node:fs"
import { loadavg } from "node:os"
import { type Engine, openLab } from "../combined/browsers.ts"
import { children, workerTime } from "../programs/thread-time.ts"
import { Core } from "./core.ts"
import { TYPESCRIPT } from "./load.ts"

const [engine, out, pages, directory, ready] = process.argv.slice(2) as [Engine, string, string, string, string?]
const USED = ["dash", "clear", "echo", "cat", "wc", "cp"]
const SIDES = { typescript: TYPESCRIPT, rust: Core.RUST, control: TYPESCRIPT } as const
type Side = keyof typeof SIDES
const FILES = 200
const TEXT = Array.from(new TextEncoder().encode("hello\n"))
const COMMANDS = { clear: "clear", pipeline: "echo hello | cat | cat | wc -c", copy: "cp -r /work/many /work/copy" } as const
/** Longer than the last work of the start, shorter than anybody types. */
const REST_MS = 300
const SETTLE_MS = 700
const HANG_MS = 30_000
const CORE_FILE = "/core/plain/kernel.wasm"

interface Result { readonly out: string; readonly err: string }
async function onePage(side: Side, page: number): Promise<void> {
  const others = new Set(children(process.pid))
  let hasRust = false
  const respond = (path: string): undefined => {
    hasRust ||= path === CORE_FILE
  }
  const lab = await openLab(engine, { dist: `${directory}/dist`, programs: `${directory}/programs`, respond })
  try {
    const roots = children(process.pid).filter((pid) => !others.has(pid))
    const sh = async (script: string, printed: string): Promise<void> => {
      const got = await lab.call<Result>("sh", script)
      if (got.out !== printed || got.err) throw new Error(`${side}: ${script}: ${JSON.stringify(got).slice(0, 400)}`)
    }
    const bootMs = await lab.call<number>("boot", { volume: "first", guests: [], core: SIDES[side] })
    if (hasRust !== (side === "rust")) throw new Error(`${side} has the wrong core`)
    await sh("echo READY", "READY\n")
    if (ready) await lab.call("preload", USED)
    await Promise.all(Array.from({ length: FILES }, (_, i) => lab.call("put", `/work/many/${i}`, TEXT)))
    await Bun.sleep(SETTLE_MS)
    const ms: Record<string, number> = {}
    const cpu: Record<string, number> = {}
    for (const [name, line] of Object.entries(COMMANDS)) {
      const before = workerTime(roots)
      ms[name] = (await lab.call<number[]>("prompts", line, 1, REST_MS))[0]!
      cpu[name] = workerTime(roots) - before
    }
    await sh("ls /work/copy | wc -l; cat /work/copy/* | wc -c", `${FILES}\n${FILES * TEXT.length}\n`)
    const disk = await lab.call<Record<string, number>>("disk")
    if (!(disk.commits! > 0)) throw new Error(`nothing was saved: ${JSON.stringify(disk)}`)
    appendFileSync(out, `${JSON.stringify({ engine, version: lab.version, side, page, load: loadavg()[0], bootMs, workers: await lab.call("workers"), commits: disk.commits, ms, cpu })}\n`)
  } finally {
    await Promise.race([lab.close(), Bun.sleep(5000)])
  }
}
let bad = 0
const names = Object.keys(SIDES) as Side[]
for (let page = 0; page < Number(pages); page++) {
  for (let i = 0; i < names.length; i++) {
    const side = names[(page + i) % names.length]!
    const late = Bun.sleep(HANG_MS).then(() => Promise.reject(new Error("late")))
    late.catch(() => {})
    await Promise.race([onePage(side, page), late]).catch((error: unknown) => {
      bad++
      console.log(engine, side, page, "FAILED", String(error).slice(0, 800))
    })
  }
}
console.log(engine, "pages that failed:", bad)
process.exit(bad)
