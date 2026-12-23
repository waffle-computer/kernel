/**
 * The first commands of a page, typed at a prompt, each on its own: `clear`, a short pipeline, `cp -r` of 200 files. Every page
 * is a new browser with an empty disk, and has the settings that every page gets.
 * Usage: bun first-commands.ts ENGINE OUT.jsonl PAGES DIRECTORY [ready|threads], where `../combined/freeze.ts` has built the
 * directory. With `ready` the programs are fetched and compiled before the first command, so that less of its time is the
 * engine's. With `threads` the first command is one with threads, compiled before.
 */
import { appendFileSync } from "node:fs"
import { loadavg } from "node:os"
import { type Engine, openLab } from "../combined/browsers.ts"
import { children, workerTime } from "../programs/thread-time.ts"
import { Core } from "../../packages/waffle/kernel/core/core.ts"
import { TYPESCRIPT } from "../../packages/waffle/kernel/core/load.ts"

const [engine, out, pages, directory, how] = process.argv.slice(2) as [Engine, string, string, string, string?]
const HOWS: Readonly<Record<string, readonly string[]>> = { ready: ["dash", "clear", "echo", "cat", "wc", "cp"], threads: ["dash", "git"] }
/** The page makes no memory for programs with threads until one of them starts. */
const LATER = { memories: 0 } as const
const SIDES = {
  typescript: { core: TYPESCRIPT }, rust: { core: Core.RUST }, "rust-later": { core: Core.RUST, ...LATER },
  "typescript-later": { core: TYPESCRIPT, ...LATER }, control: { core: TYPESCRIPT },
} as const
type Side = keyof typeof SIDES
const FILES = 200
const TEXT = Array.from(new TextEncoder().encode("hello\n"))
const COPY = "cp -r /work/many /work/copy"
const COMMANDS: Readonly<Record<string, string>> = how === "threads" ? { git: "git --version", copy: COPY } : { clear: "clear", pipeline: "echo hello | cat | cat | wc -c", copy: COPY }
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
    const bootMs = await lab.call<number>("boot", { volume: "first", guests: [], ...SIDES[side] })
    if (hasRust !== (SIDES[side].core === Core.RUST)) throw new Error(`${side} has the wrong core`)
    const { length: ahead } = await lab.call<number[]>("sharedMemories")
    if (ahead !== ("memories" in SIDES[side] ? 0 : 1)) throw new Error(`${side} has made ${ahead} memories ahead`)
    await sh("echo READY", "READY\n")
    if (how) await lab.call("preload", HOWS[how])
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
