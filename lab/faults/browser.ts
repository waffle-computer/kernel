/** The faults of `cases.ts` in one engine, each on a fresh page. Usage: browser.ts ENGINE [NUMBER OR PART OF A NAME]... */
import { type Engine, openLab } from "../combined/browsers.ts"
import { chosen, type Verdict } from "./cases.ts"

/** Only for a case that hangs. */
const HANG_MS = Number(process.env.HANG_MS ?? 20_000)
const [engine = "chromium", ...wanted] = process.argv.slice(2) as [Engine, ...string[]]
const lab = await openLab(engine, { guests: ["faults", "plain"], entries: import.meta.dir })
console.log(engine, lab.version)
let bad = 0
const cases = chosen(wanted)
for (const { fault, name } of cases) {
  await lab.reload()
  const verdict = await Promise.race([lab.call<Verdict>("fault", name), Bun.sleep(HANG_MS).then(hangs)])
  const { error } = verdict
  if (error) bad++
  console.log(engine, fault, error ? "BAD " : "good", name, error?.slice(0, 3000) ?? "")
}
async function hangs(): Promise<{ error: string }> {
  const where = await Promise.race([lab.call<string>("whereabouts"), Bun.sleep(1000)]).catch(String)
  return { error: `HANG ${String(where)}` }
}
console.log(engine, `${cases.length - bad} of ${cases.length} right`)
await Promise.race([lab.close(), Bun.sleep(5000)])
process.exit(cases.length === 0 ? 1 : bad)
