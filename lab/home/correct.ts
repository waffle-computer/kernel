/** Run the shell scripts in one engine. Usage: bun correct.ts ENGINE */
import { type Engine, openLab } from "./browsers.ts"

const engine = (process.argv[2] ?? "chromium") as Engine
const lab = await openLab(engine)
const HANG_MS = 40_000
const hang = setTimeout(async () => {
  console.log(engine, "HANG", await Promise.race([lab.call("describe"), Bun.sleep(1000)]))
  await lab.close()
  process.exit(1)
}, HANG_MS)
let bad = 0
try {
  for (const options of [{ pooled: true, meteredCalls: 256 }, {}, { borrow: false }, { gated: false }, { oneEntrance: false, pooled: true }]) {
    await lab.reload()
    await lab.call("boot", options)
    const check = await lab.call<{ total: number; bad: unknown[]; diagnostics: string }>("check")
    bad += check.bad.length
    console.log(engine, lab.version, JSON.stringify(options), `${check.total - check.bad.length} of ${check.total} scripts right`, JSON.stringify(await lab.call("counters")), check.diagnostics, check.bad.length ? JSON.stringify(check.bad).slice(0, 1500) : "")
  }
} catch (error) {
  bad++
  console.log(engine, "FAILED", String(error).slice(0, 1500))
} finally {
  clearTimeout(hang)
  await lab.close()
}
process.exit(bad)
