/** Misbehaving programs in one engine. A Chromium that traps needs the whole browser. Usage: bun abuse.ts ENGINE [WAY...] */
import { type Engine, openLab } from "./browsers.ts"

const [engine = "chromium", ...wanted] = process.argv.slice(2) as [Engine, ...string[]]
const WAYS = {
  one: { host: { spread: "none" } },
  usual: {},
  busy: { workers: 4, warm: 4, host: { spread: "busy" } },
  /** As `busy`, but a busy program goes on to the end of its slice. */
  "busy-whole": { workers: 4, warm: 4, host: { spread: "busy", wakeSliceMs: 4 } },
  park: { workers: 24, warm: 6, wait: "park", host: { spread: "none" } },
}
const LIMIT_MS = 45_000
interface Abused {
  readonly faults: readonly { right: boolean; script: string; out: string; err: string }[]
  readonly interrupts: Readonly<Record<string, { exit: { code: number; signal: number }; out: string; ms: number }>>
}
interface Neighbour { readonly guest: string; readonly runsMs: readonly number[]; readonly timerLateMs: number }
const lab = await openLab(engine, { whole: true })
let bad = 0
const at = (sorted: readonly number[], share: number): string => sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * share))]!.toFixed(2)

async function test(way: string, options: object): Promise<void> {
  await lab.reload()
  await lab.call("boot", options)
  const { faults, interrupts } = await lab.call<Abused>("abuse")
  const wrong = faults.filter(({ right }) => !right)
  const alive = Object.entries(interrupts).filter(([, { exit }]) => exit.signal !== 2 && exit.code !== 130)
  bad += wrong.length + alive.length
  console.log(engine, lab.version, way, `faults ${faults.length - wrong.length} of ${faults.length} right`, wrong.length > 0 ? JSON.stringify(wrong) : "")
  console.log(engine, way, "Ctrl-C:", Object.entries(interrupts).map(([name, { exit, ms }]) => `${name} signal ${exit.signal} code ${exit.code} ${ms.toFixed(1)} ms`).join(", "))
  for (const guest of ["none", "spin", "calls", "stats", "reads"]) {
    const { runsMs, timerLateMs } = await lab.call<Neighbour>("neighbour", guest, 100)
    const sorted = runsMs.toSorted((a, b) => a - b)
    console.log(engine, way, `beside ${guest}: sh -c clear median ${at(sorted, 0.5)} p95 ${at(sorted, 0.95)} worst ${at(sorted, 1)} ms, timer late ${timerLateMs.toFixed(1)} ms`)
  }
  for (const mib of [64, 1024]) console.log(engine, way, "grow", JSON.stringify(await lab.call("grow", mib)))
  const after = await lab.call<{ out: string }>("sh", "clear >/dev/null; echo alive")
  const audit = await lab.call<string[]>("pageAudit")
  const counts = await lab.call<{ processes: number }>("counts")
  bad += audit.length + counts.processes + (after.out === "alive\n" ? 0 : 1)
  console.log(engine, way, "after:", after.out.trim(), JSON.stringify(counts), JSON.stringify(audit), await lab.call("diagnostics").then((text) => String(text).slice(0, 300)))
}
for (const [way, options] of Object.entries(WAYS)) {
  if (wanted.length > 0 && !wanted.includes(way)) continue
  let timer: ReturnType<typeof setTimeout> | undefined
  const hang = new Promise<never>((_, reject) => {
    timer = setTimeout(async () => reject(new Error(`HANG ${await Promise.race([lab.call("describe"), Bun.sleep(1000)]).catch(String)}`)), LIMIT_MS)
  })
  await Promise.race([test(way, options), hang]).catch((error: unknown) => {
    bad++
    console.log(engine, way, "FAILED", String(error).slice(0, 2500))
  })
  clearTimeout(timer)
}
await lab.close()
process.exit(bad)
