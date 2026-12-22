/** bun kill-totals.ts RACE.json...: how many cases passed, how often readers met writers, and what the kills found, per engine. */
interface WorkerRow { readonly retries?: number }
interface Outcome { readonly kills?: number; readonly midway?: number; readonly waitMs?: { readonly p50: number; readonly max: number } }
interface Case { readonly ok: boolean; readonly result?: Outcome | readonly WorkerRow[] }

/** A case answers with its Workers' rows, alone or beside its own numbers. */
const rowsOf = (run: Case): readonly WorkerRow[] => (Array.isArray(run.result) ? run.result : (run.result as { rows?: readonly WorkerRow[] } | undefined)?.rows) ?? []

const waits = (outcome: Outcome): string => `${outcome.waitMs!.p50.toFixed(2)}/${outcome.waitMs!.max.toFixed(1)}`
const totals = new Map<string, { ok: number; cases: number; retries: number[]; kills: number; midway: number; killWaits: string[]; retired: number; retireWaits: string[] }>()

for (const path of process.argv.slice(2)) {
  const row = (await Bun.file(path).json()) as { engine: string; result: Record<string, Case> }
  const total = totals.get(row.engine) ?? { ok: 0, cases: 0, retries: [], kills: 0, midway: 0, killWaits: [], retired: 0, retireWaits: [] }
  totals.set(row.engine, total)
  let retries = 0
  for (const [name, run] of Object.entries(row.result)) {
    if (typeof run !== "object" || run === null || !("ok" in run)) continue
    total.cases++
    if (run.ok) total.ok++
    for (const worker of rowsOf(run)) retries += worker.retries ?? 0
    const outcome = run.result as Outcome
    if (name.startsWith("kill")) {
      total.kills += outcome.kills!
      total.midway += outcome.midway!
      total.killWaits.push(waits(outcome))
    }
    if (name.startsWith("retire")) {
      total.retired += outcome.kills!
      total.retireWaits.push(waits(outcome))
    }
  }
  total.retries.push(retries)
}
for (const [engine, total] of totals) console.log(engine, JSON.stringify(total))

export {}
