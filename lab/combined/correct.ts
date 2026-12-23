/** The shell scripts and the shared files in one engine, in every way the prototype can run. Usage: bun correct.ts ENGINE [WAY...] */
import { type Engine, openLab } from "./browsers.ts"
import { EXEC_CASES } from "./exec-cases.ts"
import { FILE_CASES } from "./file-cases.ts"
import { PROC_CASES } from "./proc-cases.ts"
import { STARTER_CASES } from "./starter-cases.ts"
import { VFORK_CASES } from "./vfork-cases.ts"
import type { SlotCounts } from "./slots.ts"

const [engine = "chromium", ...wanted] = process.argv.slice(2) as [Engine, ...string[]]
const HANG_MS = 40_000
const FOUR = { workers: 4, warm: 4 }
const WAYS = {
  one: { host: { spread: "none" } },
  /** Every instance that is kept is compared with one that never ran. */
  "one-checked": { host: { spread: "none", checked: true } },
  "busy-checked": { ...FOUR, host: { spread: "busy", checked: true } },
  "one-opfs": { volume: "check1", host: { spread: "none" } },
  busy: { ...FOUR, host: { spread: "busy" } },
  /** What a page gets when it asks for nothing: one Worker, and others when programs compute side by side. */
  usual: {},
  "usual-opfs": { volume: "check4", host: { checked: true } },
  "stages-opfs": { ...FOUR, volume: "check2", host: { spread: "stages" } },
  park: { workers: 24, warm: 6, wait: "park", host: { spread: "none" } },
  "park-opfs": { workers: 24, warm: 6, wait: "park", volume: "check3", host: { spread: "stages" } },
}
const lab = await openLab(engine)
let bad = 0

interface Checked { total: number; bad: unknown[]; diagnostics: string }
async function check(way: string, options: object): Promise<void> {
  await lab.reload()
  const bootMs = await lab.call<number>("boot", options)
  const scripts = await lab.call<Checked>("check")
  const files = await lab.call<Checked>("check", FILE_CASES.concat(PROC_CASES, EXEC_CASES, VFORK_CASES, STARTER_CASES))
  const audit = await lab.call<string[]>("pageAudit")
  const { batches } = await lab.call<{ batches: number[] }>("loop", "clear", 100, 5)
  const left = way.startsWith("park") ? undefined : await lab.call<SlotCounts>("leftovers")
  const unchecked = way.endsWith("checked") && left!.checked < 100 ? ["too few comparisons"] : []
  const wrong = scripts.bad.concat(files.bad, audit, left?.wrong ?? [], unchecked)
  bad += wrong.length
  console.log(engine, lab.version, way, `boot ${bootMs.toFixed(0)} ms, scripts ${scripts.total - scripts.bad.length} of ${scripts.total}, files ${files.total - files.bad.length} of ${files.total}, clear ms`, batches.map((ms) => ms.toFixed(3)).join(" "), "Workers", await lab.call("workers"), JSON.stringify(await lab.call("counters")), JSON.stringify(await lab.call("counts")), JSON.stringify(left), wrong.length > 0 ? JSON.stringify(wrong).slice(0, 2500) : "", files.diagnostics.slice(0, 600))
}
for (const [way, options] of Object.entries(WAYS)) {
  if (wanted.length > 0 && !wanted.includes(way)) continue
  let timer: ReturnType<typeof setTimeout> | undefined
  const hang = new Promise<never>((_, reject) => {
    timer = setTimeout(async () => reject(new Error(`HANG ${await Promise.race([lab.call("describe"), Bun.sleep(1000)]).catch(String)}`)), HANG_MS)
  })
  try {
    await Promise.race([check(way, options), hang])
  } catch (error) {
    bad++
    console.log(engine, way, "FAILED", String(error).slice(0, 3000))
  }
  clearTimeout(timer)
}
await lab.close()
process.exit(bad)
