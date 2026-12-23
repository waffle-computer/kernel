/**
 * What short commands and pipelines cost in one engine, for each way to place programs. Every script's output is
 * checked. Usage: bun measure.ts ENGINE OUT.jsonl [WAY,...] [ROUNDS]
 */
import { appendFileSync } from "node:fs"
import { loadavg } from "node:os"
import { type Engine, openLab } from "./browsers.ts"

const [engine = "chromium", out = "/dev/null", wanted = "one,busy,stages,park", rounds = "2"] = process.argv.slice(2) as [Engine, string?, string?, string?]
const FOUR = { workers: 5, warm: 5 }
const WAYS: Readonly<Record<string, object>> = {
  one: { host: { spread: "none" } },
  /** Another Worker only when this one is crowded; background jobs are not told apart. */
  crowded: { ...FOUR, host: { spread: "crowded" } },
  busy: { ...FOUR, host: { spread: "busy" } },
  stages: { ...FOUR, host: { spread: "stages" } },
  park: { workers: 24, warm: 8, wait: "park", host: { spread: "none" } },
  "park-stages": { workers: 24, warm: 8, wait: "park", host: { spread: "stages" } },
}
/** Name, the body of a shell loop, what the whole loop prints, turns per batch and batches. */
const LOOPS = [
  ["clear", "clear >/dev/null", "", 200, 8],
  ["cat /dev/null", "cat /dev/null", "", 200, 8],
  ["( : )", "( : )", "", 200, 8],
  ["$(clear)", "x=$(clear)", "", 100, 8],
  ["4 stages, minimal", "echo hello | cat | cat | wc -c", "6\n", 25, 12],
  ["4 stages, data", "seq 1 5000 | sort -r | head -n 100 | wc -l", "100\n", 5, 12],
] as const
/** `sort -r` of 1 to 50,000 begins with 9999. */
const SORTS = "for j in 1 2 3 4; do (seq 1 50000 | sort -r | head -n 1) & done; wait"
interface Result { readonly out: string; readonly err: string; readonly ms: number }
const lab = await openLab(engine)
const HANG_MS = 25_000
/** Fails with what every Worker does when the page's answer does not come. */
async function ask<T>(op: string, ...args: unknown[]): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const work = lab.call<T>(op, ...args)
  const hang = new Promise<never>((_, reject) => {
    timer = setTimeout(async () => reject(new Error(`HANG in ${op} ${String(args[0]).slice(0, 80)}\n${await Promise.race([lab.call("whereabouts"), Bun.sleep(1000)]).catch(String)}`)), HANG_MS)
  })
  work.catch(() => {})
  return Promise.race([work, hang]).finally(() => clearTimeout(timer))
}
let bad = 0
const quantile = (list: readonly number[], share: number): number => list.toSorted((a, b) => a - b)[Math.min(list.length - 1, Math.floor(list.length * share))]!
const loop = (body: string, count: number): string => `i=0; while [ $i -lt ${count} ]; do ${body}; i=$((i+1)); done; echo $i`

async function batches(body: string, printed: string, count: number, times: number): Promise<number[]> {
  const ms: number[] = []
  for (let i = 0; i <= times; i++) {
    const empty = await ask<Result>("sh", loop(":", count))
    const full = await ask<Result>("sh", loop(body, count))
    if (full.out !== `${printed.repeat(count)}${count}\n` || full.err) throw new Error(`${body}: ${JSON.stringify(full).slice(0, 400)}`)
    // The first batch warms the engine up.
    if (i > 0) ms.push((full.ms - empty.ms) / count)
  }
  return ms
}
async function measure(way: string, round: number): Promise<void> {
  await lab.reload()
  const load = loadavg()[0]
  const bootMs = await ask<number>("boot", WAYS[way]!)
  const cases: Record<string, readonly number[]> = {}
  cases["first command"] = [(await ask<Result>("sh", "echo hi")).ms]
  cases["first clear"] = [(await ask<Result>("sh", "clear")).ms]
  for (const [name, body, printed, count, times] of LOOPS) {
    cases[name] = await batches(body, printed, count, times)
  }
  const sorts: number[] = []
  for (let i = 0; i < 6; i++) {
    const got = await ask<Result>("sh", SORTS)
    if (got.out !== "9999\n".repeat(4)) throw new Error(JSON.stringify(got).slice(0, 400))
    sorts.push(got.ms)
  }
  cases["4 sorts behind a shell"] = sorts
  cases["clear at a prompt"] = await ask<number[]>("prompts", "clear", 12, 300)
  const counters = await ask("counters")
  const row = { at: new Date().toISOString(), engine, version: lab.version, commit: process.env.LAB_COMMIT, way, round, load, bootMs, workers: await ask("workers"), memories: await ask("memories"), counters, cases }
  appendFileSync(out, `${JSON.stringify(row)}\n`)
  console.log(engine, way, `boot ${bootMs.toFixed(0)}, load ${load?.toFixed(0)}:`, Object.entries(cases).map(([name, ms]) => `${name} ${quantile(ms, 0.5).toFixed(3)} (p95 ${quantile(ms, 0.95).toFixed(3)}, ${ms.length})`).join("; "), JSON.stringify(counters))
}
for (let round = 0; round < Number(rounds); round++) {
  for (const way of wanted.split(",")) {
    await measure(way, round).catch(async (error: unknown) => {
      bad++
      console.log(engine, way, "FAILED", String(error).slice(0, 4000))
    })
  }
}
await Promise.race([lab.close(), Bun.sleep(5000)])
process.exit(bad)
