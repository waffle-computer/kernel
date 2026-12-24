import { parseArgs } from "node:util"
import { prepareSubject } from "../engine.ts"
import { caseNames, cases, EVERY_ONE, type CaseName } from "./cases.ts"
import { chosenDefects } from "./defects.ts"
import { diskSuiteWith } from "./suite.ts"
import { runInput, showTrace } from "./trace.ts"

/**
 * Run directed cases and print what happened, line by line: `bun case.ts [--with DEFECT,…] [--brief] [--harm] [NAME…]`.
 * With `--harm` every saved block is harmed in the end, one at a time.
 */
const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { with: { type: "string" }, brief: { type: "boolean" }, harm: { type: "boolean" } },
})
const code = values.with ?? "as it is"
const subject = await prepareSubject(diskSuiteWith(code, ...chosenDefects(values.with)))

for (const name of positionals.length > 0 ? positionals : caseNames) {
  const input = cases[name as CaseName]
  if (!input) throw new Error(`No case ${name}, only: ${caseNames.join(", ")}`)
  const report = await runInput(subject, values.harm ? { ...input, harms: EVERY_ONE } : input)
  console.log(`\n== ${name}, code ${code}: ${report.verdict}`)
  const { violation } = report
  if (!values.brief) showTrace(report)
  else if (violation) console.log(`${violation.property}: ${violation.cause}`)
}
