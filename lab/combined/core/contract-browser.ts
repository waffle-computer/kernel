/** The contract test in one engine. Usage: bun contract-browser.ts ENGINE */
import { type Engine, openLab } from "../browsers.ts"
import { HARD_PARTS } from "../../core-rust/hard.ts"
import { PARTS, type PartResult, show } from "./parts.ts"

const [engine = "chromium"] = process.argv.slice(2) as [Engine]
const AT_ONCE = 4
/** Chromium has too little room for the memories of more. */
const TOGETHER_AT_ONCE = engine === "chromium" ? 1 : AT_ONCE
const isTogether = (part: string): boolean => part.startsWith("together")
const lab = await openLab(engine)
const parts = PARTS.concat(HARD_PARTS)
let bad = 0
async function work(left: string[]): Promise<void> {
  for (let part = left.shift(); part; part = left.shift()) {
    const result = await lab.call<PartResult>("contract", part).catch((error: unknown) => ({ text: "", bad: [String(error)] }))
    bad += result.bad.length
    show(`${engine} ${lab.version}`, part, result)
  }
}
const workers = (count: number, left: string[]): Promise<unknown> => Promise.all(Array.from({ length: count }, () => work(left)))
await workers(AT_ONCE, parts.filter((part) => !isTogether(part)))
await workers(TOGETHER_AT_ONCE, parts.filter(isTogether))
await lab.close()
process.exit(Math.min(bad, 1))
