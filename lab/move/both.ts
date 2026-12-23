/**
 * Runs the same programs on main or on the new kernel, in a browser.
 * Usage: bun both.ts build DIST, which makes the pages of both. `MAIN_ROOT` is `packages/waffle` of a checkout of main.
 * Then: bun both.ts ENGINE new|main DIST OUT.jsonl [SHARE] [plain]. The programs are in `LAB_PROGRAMS`. With `plain` main
 * gets no files of copies, as with the released programs. SHARE is `2/4` for the second of four shares of
 * the cases, or words that are in the names of the wanted ones. `LAB_WORKERS` says how many Workers the new kernel starts with.
 */
import { appendFile, cp } from "node:fs/promises"
import { buildInto } from "../combined/browsers.ts"
import { buildBrowserBundle } from "../home/scoreboard/lib/waffle-bundle.ts"
import type { Engine } from "../home/browsers.ts"
import type { Ran } from "../programs/machine.ts"
import { openSite, System } from "../programs/site.ts"
import { AT_TERMINALS, SCRIPTS } from "./both-cases.ts"

const HERE = import.meta.dir
const MAIN_WORKERS = ["fs-worker", "opfs-io-worker", "preview1-worker", "notification-worker", "process-owner-worker"]
const LIMIT_MS = 60_000
const SETTLED_MS = 5_000
const LOOK_MS = 100

async function buildMain(dist: string, mainRoot = process.env.MAIN_ROOT!): Promise<void> {
  await Bun.write(`${dist}/page.js`, await buildBrowserBundle(`${HERE}/both-main-page.ts`, mainRoot))
  for (const name of MAIN_WORKERS) {
    const worker = await buildBrowserBundle(`${mainRoot}/browser/${name}.ts`, mainRoot)
    for (const path of [`${name}.ts`, `browser/${name}.ts`]) await Bun.write(`${dist}/${path}`, worker)
  }
  await cp(`${mainRoot}/interrupt/wafflify.wasm`, `${dist}/wafflify.wasm`)
}
async function buildNew(dist: string): Promise<void> {
  await buildInto(dist, [], `${HERE}/../terminals`)
  const page = await Bun.build({ entrypoints: [`${HERE}/both-lab-page.ts`], outdir: dist, naming: "page.js", target: "browser", format: "esm" })
  if (!page.success) throw new AggregateError(page.logs)
}

if (process.argv[2] === "build") {
  const [to] = process.argv.slice(3) as [string]
  await Promise.all([buildMain(`${to}/${System.MAIN}`), buildNew(`${to}/${System.NEW}`)])
  process.exit(0)
}
const [engine, system, dist, out, wanted = "", plain] = process.argv.slice(2) as [Engine, System, string, string, string?, string?]
const site = await openSite(engine, system, dist)
if (!plain) await site.page.evaluate("globalThis.waffleCopies = true")
let [total, bad] = [0, 0]
async function note(name: string, problem: string, ms: number): Promise<void> {
  total++
  bad += Number(problem !== "")
  await appendFile(out, `${JSON.stringify({ engine, version: site.version, system, name, right: problem === "", ms: Math.round(ms), ...(problem && { problem: problem.slice(0, 1500) }) })}\n`)
  if (problem) console.log(engine, system, "WRONG", name, problem.slice(0, 700))
}
const workers = Number(process.env.LAB_WORKERS ?? 1)
await site.call("boot", { storage: "opfs", workers })
const [, share, of] = /^(\d+)\/(\d+)$/.exec(wanted) ?? []
/** Picks from all cases, so that those with Python or `git` are not all in one browser. */
const isMine = (name: string, at: number): boolean => (of ? at % Number(of) === Number(share) - 1 : name.includes(wanted))
const scripts = SCRIPTS.flatMap((one) => one.shells.map((shell) => ({ ...one, shell, name: `${shell}: ${one.name}` }))).filter(({ name }, at) => isMine(name, at))
const terminals = AT_TERMINALS.map((one, index) => ({ ...one, index })).filter(({ name, index }) => isMine(name, index))
if (scripts.some(({ python }) => python) || terminals.some(({ python }) => python)) await site.call("python")
for (const { name, shell, script, out: expected } of scripts) {
  await site.call("run", "cd /; rm -rf /work /tmp; mkdir /work /tmp", "dash")
  const ran = await site.call<Ran>("run", script, shell, LIMIT_MS)
  await note(name, ran.out === expected ? "" : JSON.stringify(ran), ran.ms)
}
for (const { name, index } of terminals) {
  const started = performance.now()
  await note(name, await site.page.evaluate(`atTerminal(${index})`), performance.now() - started)
}
interface State { readonly wrong: string[]; readonly numbers: Readonly<Record<string, number>> }
/** What the last terminal had needs a moment to end after it is closed. */
async function settled(): Promise<State> {
  const from = performance.now()
  for (;;) {
    const state = await site.call<State>("state")
    if (!state.numbers.processes || performance.now() - from > SETTLED_MS) return state
    await Bun.sleep(LOOK_MS)
  }
}
const state = await settled()
if (state.numbers.processes) await note("processes left", JSON.stringify(state), 0)
if (state.wrong.length > 1 || (system === System.MAIN && state.wrong.length > 0)) await note("tables", JSON.stringify(state.wrong), 0)
await appendFile(out, `${JSON.stringify({ engine, version: site.version, system, workers, total, bad, numbers: state.numbers })}\n`)
console.log(engine, system, `${total - bad} of ${total} right`, JSON.stringify(state).slice(0, 400))
await Promise.race([site.close(), Bun.sleep(5000)])
process.exit(Number(bad > 0))
