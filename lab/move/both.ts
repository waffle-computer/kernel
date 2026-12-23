/**
 * Runs the same programs on main or on the new kernel, in a browser.
 * Usage: bun both.ts build DIST, which makes the pages of both. `MAIN_ROOT` is `packages/waffle` of a checkout of main.
 * Then: bun both.ts ENGINE new|main DIST OUT.jsonl [WORDS] [plain]. The programs are in `LAB_PROGRAMS`. With `plain` main
 * gets no files of copies, as with the released programs. WORDS picks the cases whose names have them.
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
const [engine, system, dist, out, words = "", plain] = process.argv.slice(2) as [Engine, System, string, string, string?, string?]
const site = await openSite(engine, system, dist)
if (!plain) await site.page.evaluate("globalThis.waffleCopies = true")
let [total, bad] = [0, 0]
async function note(name: string, problem: string, ms: number): Promise<void> {
  total++
  bad += Number(problem !== "")
  await appendFile(out, `${JSON.stringify({ engine, version: site.version, system, name, right: problem === "", ms: Math.round(ms), ...(problem && { problem: problem.slice(0, 1500) }) })}\n`)
  if (problem) console.log(engine, system, "WRONG", name, problem.slice(0, 700))
}
await site.call("boot", { storage: "opfs" })
const wantsPython = ({ python, name }: { readonly python?: boolean; readonly name: string }): boolean => python === true && name.includes(words)
if (SCRIPTS.some(wantsPython) || AT_TERMINALS.some(wantsPython)) await site.call("python")
for (const { name, shells, script, out: wanted } of SCRIPTS.filter(({ name }) => name.includes(words))) {
  for (const shell of shells) {
    await site.call("run", "cd /; rm -rf /work /tmp; mkdir /work /tmp", "dash")
    const ran = await site.call<Ran>("run", script, shell, LIMIT_MS)
    await note(`${shell}: ${name}`, ran.out === wanted ? "" : JSON.stringify(ran), ran.ms)
  }
}
for (const [index, { name }] of AT_TERMINALS.entries()) {
  if (!name.includes(words)) continue
  const started = performance.now()
  await note(name, await site.page.evaluate(`atTerminal(${index})`), performance.now() - started)
}
const state = await site.call<{ wrong: string[]; numbers: Record<string, number> }>("state")
if (state.wrong.length > 1 || (system === System.MAIN && state.wrong.length > 0)) await note("tables", JSON.stringify(state.wrong), 0)
await appendFile(out, `${JSON.stringify({ engine, version: site.version, system, total, bad, numbers: state.numbers })}\n`)
console.log(engine, system, `${total - bad} of ${total} right`, JSON.stringify(state).slice(0, 400))
await Promise.race([site.close(), Bun.sleep(5000)])
process.exit(Number(bad > 0))
