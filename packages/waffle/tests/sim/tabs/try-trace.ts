import { prepareSubject, runSeed } from "../engine.ts"
import { tabsSuite } from "./suite.ts"
const subject = await prepareSubject(tabsSuite)
for (const seed of process.argv.slice(2)) {
  const report = await runSeed(subject, BigInt(seed))
  console.log(`=== FULL ${seed}`, report.violation)
  console.log(report.lines.join("\n"))
}
