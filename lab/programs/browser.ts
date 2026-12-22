/**
 * The cases in a browser, on one of the two kernels, against what Linux printed.
 * Usage: bun browser.ts ENGINE new|main WAY OUT.jsonl [dash|bash] [PROGRAM,...]
 */
import { appendFile } from "node:fs/promises"
import type { Engine } from "../home/browsers.ts"
import { CASES, type Case } from "./cases.ts"
import type { Answer } from "./expected.ts"
import { type BootOptions, type Ran, type Script, Storage } from "./machine.ts"
import { openSite, type System } from "./site.ts"

const FOUR = { workers: 4, spread: "busy" }
const PARK = { workers: 24, warm: 6, wait: "park" }
const WAYS: Readonly<Record<string, BootOptions>> = {
  memory: { storage: Storage.MEMORY },
  opfs: { storage: Storage.OPFS },
  "busy-opfs": { storage: Storage.OPFS, ...FOUR },
  "park-opfs": { storage: Storage.OPFS, ...PARK },
}
const [engine, system, way, out, shell, ids] = process.argv.slice(2) as [Engine, System, string, string, string?, string?]
const answers = (await Bun.file(`${import.meta.dir}/expected.json`).json()) as Record<string, Answer>
const wanted = ids?.split(",")
const PYTHON = "python"

function chosen(one: string): Case[] {
  return CASES.filter(({ id, bash }) => (!bash || one === "bash") && (!wanted || wanted.includes(id)))
}
const site = await openSite(engine, system)
const bootMs = await site.call<number>("boot", WAYS[way])
let [total, bad] = [0, 0]
for (const one of shell ? [shell] : ["dash", "bash"]) {
  const cases = chosen(one).toSorted((a, b) => Number(a.id === PYTHON) - Number(b.id === PYTHON))
  let python = false
  for (const each of cases) {
    if (each.id === PYTHON && !python) await site.call("python")
    python ||= each.id === PYTHON
    const script: Script = { id: each.id, script: each.script, shell: one }
    const [got] = await site.call<[Ran]>("scripts", [script])
    const right = got.out === (each.out ?? answers[each.script]!.out)
    total++
    bad += Number(!right)
    await appendFile(out, `${JSON.stringify({ engine, version: site.version, system, way, ...script, right, ...(right ? { ms: got.ms } : { ...got, out: got.out.slice(0, 1500), err: got.err.slice(-1500) }) })}\n`)
  }
}
const state = await site.call<{ wrong: string[] }>("state")
await appendFile(out, `${JSON.stringify({ engine, version: site.version, system, way, bootMs, total, bad, state })}\n`)
console.log(engine, system, way, `boot ${bootMs.toFixed(0)} ms, ${total - bad} of ${total} right`, JSON.stringify(state).slice(0, 700))
await site.close()
