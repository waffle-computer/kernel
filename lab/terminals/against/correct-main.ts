/** The cases of the prototype on main, to see that they ask for what programs get today. Usage: correct-main.ts ENGINE [PART OF A NAME...] */
import type { Engine } from "../../combined/browsers.ts"
import type { Verdict } from "../cases.ts"
import { openMain } from "./main.ts"

const [engine, ...wanted] = process.argv.slice(2) as [Engine, ...string[]]
const main = await openMain(engine)
try {
  await main.call("boot")
  const verdicts = await main.call<Verdict[]>("cases", wanted)
  for (const { name, ms, error } of verdicts) console.log(error ? "BAD " : "good", name, `${ms} ms`, error ?? "")
  console.log(`main, ${engine}: ${verdicts.filter(({ error }) => !error).length} of ${verdicts.length} right`)
} finally {
  await main.close()
}
process.exit(0)
