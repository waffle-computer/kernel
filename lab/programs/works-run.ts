/**
 * The works in a browser, on both kernels in turn. Usage: bun works-run.ts ENGINE SYSTEM,... OUT.jsonl COUNT ID,...|works|probes|rows [WAY]
 * `BUILD` names the build of the programs in the records, when several take turns.
 * Every work gets a page of its own, so none finds what another left.
 */
import { appendFile } from "node:fs/promises"
import { loadavg } from "node:os"
import type { Engine } from "../home/browsers.ts"
import { type BootOptions, type Ran, Storage } from "./machine.ts"
import { openSite, type Site, type System } from "./site.ts"
import { ALL, PROBES, ROWS, type Work, WORKS } from "./works.ts"

const WAYS: Readonly<Record<string, BootOptions>> = {
  memory: { storage: Storage.MEMORY },
  opfs: { storage: Storage.OPFS },
  "busy-opfs": { storage: Storage.OPFS, workers: 4, spread: "busy" },
}
const GROUPS: Readonly<Record<string, readonly Work[]>> = { works: WORKS, probes: PROBES, rows: ROWS }
const LIMIT_MS = Number(process.env.WORK_LIMIT_MS ?? 60_000)
const [engine, systems, out, count, ids, way = "opfs"] = process.argv.slice(2) as [Engine, string, string, string, string, string?]
const answers = (await Bun.file(`${import.meta.dir}/works-expected.json`).json()) as Record<string, string>
const all = ALL()
const chosen = GROUPS[ids] ?? ids.split(",").map((id) => all.find((work) => work.id === id)!)

const load = (): number => loadavg()[0]!
async function one(site: Site, system: string, { id, shell, before = "", script, python }: Work): Promise<void> {
  await site.reload()
  const bootMs = await site.call<number>("boot", WAYS[way])
  await site.call("works")
  if (python) await site.call("python")
  const loadBefore = load()
  let runs: Ran[] = []
  let failed: string | undefined
  try {
    runs = await site.call<Ran[]>("times", script, shell, Number(count), before, LIMIT_MS)
  } catch (error) {
    failed = String(error).slice(0, 1000)
  }
  const state = await site.call("state").catch(String)
  const wrong = runs.find((run) => run.out !== answers[id])
  const ms = runs.map((run) => Number(run.ms.toFixed(1)))
  await appendFile(out, `${JSON.stringify({ engine, version: site.version, system, build: process.env.BUILD, way, id, ms, right: runs.length > 0 && !wrong, ...(wrong && { got: wrong.out.slice(0, 500), status: wrong.status, err: wrong.err.slice(-1500) }), failed, bootMs, state, load: [loadBefore, load()] })}\n`)
  console.log(engine, system, id, ms.join(" "), wrong ? `WRONG ${JSON.stringify(wrong.out).slice(0, 200)} ${wrong.err.slice(-400)}` : "", failed ?? "")
}
const sites: [string, Site][] = []
for (const system of systems.split(",")) sites.push([system, await openSite(engine, system as System)])
for (const work of chosen) for (const [system, site] of sites) await one(site, system, work)
for (const [, site] of sites) await site.close()
