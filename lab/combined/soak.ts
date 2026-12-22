/**
 * Programs in several Workers for a given time, or one program Worker beside the disk Worker. WebKit for Linux can
 * stop for good in either. Usage: bun soak.ts ENGINE SECONDS WAY...
 */
import { type Engine, openLab } from "./browsers.ts"

const [engine = "webkit", seconds = "30", ...wanted] = process.argv.slice(2) as [Engine, string?, ...string[]]
/** Four shell loops with a pipeline and short commands beside them, each time in a new shell. */
const MIXED = {
  script: `for j in 1 2 3 4; do (i=0; while [ $i -lt 40000 ]; do i=$((i+1)); done; echo $i) & done
i=0; while [ $i -lt 10 ]; do echo hello | cat | cat | wc -c; clear >/dev/null; i=$((i+1)); done; wait`,
  right: "40000\n40000\n40000\n40000\n" + "6\n".repeat(10),
}
/** What the scoreboard does with 200 files, where one program Worker and the disk Worker are the only ones. */
const COPIES = {
  before: "for d in 0 1 2 3 4 5 6 7 8 9; do mkdir -p tree/d$d; for f in 0 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19; do seq $d$f 1500 >tree/d$d/f$f.txt; done; done",
  script: "rm -rf t; cp -r tree t; cat t/d*/f*.txt >o; sha256sum <o >o1; find t -type f | wc -l; cat t/d1/f3.txt | head -n 1",
  right: "200\n13\n",
}
interface Disk { readonly commits: number; readonly flushUs: number; readonly pagesIn: number }
interface Way { readonly options: object; readonly job: { before?: string; script: string; right: string } }
const WAYS: Readonly<Record<string, Way>> = {
  one: { options: { host: { spread: "none" } }, job: MIXED },
  usual: { options: { restMs: 50 }, job: MIXED },
  busy: { options: { workers: 5, warm: 5, host: { spread: "busy" } }, job: MIXED },
  stages: { options: { workers: 5, warm: 5, host: { spread: "stages" } }, job: MIXED },
  park: { options: { workers: 24, warm: 8, wait: "park", host: { spread: "stages" } }, job: MIXED },
  "copies-memory": { options: { host: { spread: "none" } }, job: COPIES },
  copies: { options: { volume: "soak", diskNapMs: 0, host: { spread: "none" } }, job: COPIES },
  "copies-nap": { options: { volume: "soak", diskNapMs: 100, host: { spread: "none" } }, job: COPIES },
}
const HANG_MS = 15_000
/** A round that takes longer is reported with what the disk did meanwhile. */
const SLOW_MS = 500
const LINES = 40
const sorted = (text: string): string => text.split("\n").toSorted().join()
let bad = 0
for (const way of wanted.length > 0 ? wanted : ["busy", "stages"]) {
  const { options, job } = WAYS[way]!
  const lab = await openLab(engine)
  await lab.call("boot", options)
  if (job.before) await lab.call("sh", job.before)
  const end = performance.now() + Number(seconds) * 1000
  const ms: number[] = []
  let failed = ""
  const slow: string[] = []
  const disk = async (): Promise<Disk> => lab.call<Disk>("disk")
  let before = await disk()
  while (performance.now() < end && !failed) {
    const run = lab.call<{ out: string; ms: number; err: string }>("sh", job.script)
    const got = await Promise.race([run, Bun.sleep(HANG_MS)])
    if (!got) failed = `HANG after ${ms.length} rounds: ${String(await Promise.race([lab.call("whereabouts"), Bun.sleep(1000)]).catch(String)).split("\n").slice(0, LINES).join("\n  ")}`
    else if (sorted(got.out) !== sorted(job.right)) failed = `WRONG ${JSON.stringify(got).slice(0, 500)}`
    else ms.push(got.ms)
    const after = await disk()
    if (got && got.ms > SLOW_MS) slow.push(`${got.ms.toFixed(0)} ms with ${after.commits - before.commits} commits, flushes ${((after.flushUs - before.flushUs) / 1000).toFixed(0)} ms, ${after.pagesIn - before.pagesIn} pages in`)
    before = after
  }
  if (failed) bad++
  ms.sort((a, b) => a - b)
  const at = (share: number): string | undefined => ms[Math.min(ms.length - 1, Math.floor(ms.length * share))]?.toFixed(0)
  console.log(engine, lab.version, way, `${ms.length} rounds, median ${at(0.5)} ms, p95 ${at(0.95)}, worst ${at(1)} ms`, failed || "ok", slow.length > 0 ? `${slow.length} slow: ${slow.slice(0, 6).join("; ")}` : "")
  await Promise.race([lab.close(), Bun.sleep(5000)])
}
process.exit(bad)
