import { prepareSubject, runCase, runSeed, SeededDecisions } from "../engine.ts"
import { knownCases } from "./cases.ts"
import { tabsSuite } from "./suite.ts"
const subject = await prepareSubject(tabsSuite)
for (const seed of process.argv.slice(2)) {
  const report = await runSeed(subject, BigInt(seed))
  console.log(`=== FULL ${seed}`, report.violation)
  console.log(report.lines.slice(-400).join("\n"))
}
for (const [name, input] of Object.entries(knownCases)) {
  const met: Record<string, number> = {}
  let shown = 0
  for (let draw = 0; draw < 60; draw++) {
    const report = await runCase(subject, { seed: 0n, input, decisions: new SeededDecisions(BigInt(draw)) })
    const keys = Object.keys(report.coverage.sometimes).filter((key) => key.startsWith("known.")).concat(report.violation ? [report.violation.cause] : [])
    for (const key of keys) met[key] = (met[key] ?? 0) + 1
    if (name in report.coverage.sometimes || shown++ > 0) continue
    console.log(`=== CASE ${name}`)
    for (const line of report.lines) if (line.includes('"notes"')) console.log(line)
  }
  console.log("CASE", name, met)
}
