/**
 * The cases in a browser. Usage: correct.ts ENGINE [PART OF A NAME...]. WORKERS says how many Workers there may be. */
import { type Engine, openLab } from "../combined/browsers.ts"
import { GUEST_NAMES } from "../combined/guest-names.ts"
import { ADDED_GUESTS } from "../combined/places.ts"
import type { Verdict } from "./cases.ts"

const [engine, ...wanted] = process.argv.slice(2) as [Engine, ...string[]]
const lab = await openLab(engine, { entries: import.meta.dir })
let bad = 0
try {
  await lab.call("boot", { workers: Number(process.env.WORKERS ?? 4), guests: GUEST_NAMES.concat(ADDED_GUESTS) })
  const verdicts = await lab.call<Verdict[]>("cases", wanted)
  for (const { name, ms, error } of verdicts) console.log(error ? "BAD " : "good", name, `${ms} ms`, error ?? "")
  const wrong = await lab.call<string[]>("audits")
  if (wrong.length > 0) console.log("tables", wrong)
  bad = verdicts.filter(({ error }) => error).length + wrong.length
  console.log(`${engine}: ${verdicts.length - verdicts.filter(({ error }) => error).length} of ${verdicts.length} right`)
} finally {
  await lab.close()
}
process.exit(bad)
