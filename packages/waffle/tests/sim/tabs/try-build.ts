import { prepareSubject, runSeed } from "../engine.ts"
import { tabsSuite } from "./suite.ts"
const [from = "0", to = "20", shown = "3", mutant] = process.argv.slice(2)
const subject = await prepareSubject(tabsSuite, mutant)
const reached = new Map<string, number>()
const failures = new Map<string, bigint[]>()
let events = 0
const began = performance.now()
for (let seed = BigInt(from); seed < BigInt(to); seed++) {
  const report = await runSeed(subject, seed)
  events += report.events
  for (const name of Object.keys(report.coverage.sometimes)) reached.set(name, (reached.get(name) ?? 0) + 1)
  if (report.verdict === "passed") continue
  const what = `${report.verdict} ${report.violation?.property}: ${report.violation?.cause}`
  const seeds = failures.get(what) ?? []
  failures.set(what, seeds.concat(seed))
  if (failures.size > Number(shown) || seeds.length > 0) continue
  console.log(`=== seed ${seed} ${what}`)
  for (const line of report.lines) {
    const { at, on, detail, notes } = JSON.parse(line) as { at?: number; on?: string; detail?: unknown; notes?: unknown[] }
    if (notes) console.log(`${(at ?? 0) / 1000} ${on} ${typeof detail === "string" ? detail : ""} ${notes.map((note) => JSON.stringify(note)).join(" ")}`)
  }
  console.log(report.violation?.detail)
  if (/escape|Restart|never|deadline/.test(what)) console.log(report.lines.slice(-90).join("\n"))
}
console.log(Object.fromEntries(reached))
for (const [what, seeds] of failures) console.log(seeds.length, what, seeds.slice(0, 8).join(" "))
console.log({ events, ms: performance.now() - began })
