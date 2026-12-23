/** The contract test in one engine. Usage: bun contract-browser.ts ENGINE */
import { type Engine, openLab } from "../browsers.ts"
import { HARD_PARTS } from "../../core-rust/hard.ts"
import { PARTS, type PartResult, show } from "./parts.ts"

const [engine = "chromium"] = process.argv.slice(2) as [Engine]
const AT_ONCE = 4
const lab = await openLab(engine)
const left = PARTS.concat(HARD_PARTS)
let bad = 0
async function work(): Promise<void> {
  for (let part = left.shift(); part; part = left.shift()) {
    const result = await lab.call<PartResult>("contract", part).catch((error: unknown) => ({ text: "", bad: [String(error)] }))
    bad += result.bad.length
    show(`${engine} ${lab.version}`, part, result)
  }
}
await Promise.all(Array.from({ length: AT_ONCE }, work))
await lab.close()
process.exit(Math.min(bad, 1))
