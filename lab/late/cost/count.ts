/**
 * How many instructions of the processor one call takes, which hardly depends on what else the machine does.
 * Usage: bun count.ts ENGINE OUT.jsonl SECONDS NAME=DIRECTORY... on the PC's fast cores. `table.ts` makes the table.
 *
 * `perf` counts everything that a side's browser does while a program makes a number of calls, and again three times as many.
 * What the second one takes more is the calls' own.
 */
import { appendFileSync, readdirSync, readFileSync } from "node:fs"
import { loadavg } from "node:os"
import { type Engine, type Lab, openLab } from "../../combined/browsers.ts"
import type { Result } from "../../combined/driver.ts"

const [engine, out, seconds, ...named] = process.argv.slice(2) as [Engine, string, string, ...string[]]
interface Side { readonly name: string; readonly commit: string; readonly lab: Lab; readonly pids: readonly number[] }

/** How often each is done for the smaller number, and the shell commands of those that are whole commands. */
const CALLS = 20_000
const COPIES = 40
const CASES: Readonly<Record<string, { readonly few: number; readonly script?: string }>> = {
  stat: { few: CALLS }, "stat-many": { few: CALLS }, "open-close": { few: CALLS }, "open-many": { few: CALLS },
  "cp and rm of 200 files": { few: COPIES, script: "cp -r /tmp/many /tmp/copy; rm -r /tmp/copy" },
  "cp and rm of no files": { few: 2 * COPIES, script: "cp -r /tmp/none /tmp/copy; rm -r /tmp/copy" },
}
const MANY = 3
const WARM = 5
const wanted = (process.env.LATE_CASES ?? Object.keys(CASES).join()).split(",")
const COUNTERS = { instructions: "cpu_core/instructions/u", cycles: "cpu_core/cycles/u" } as const
/** `perf` says nothing when it has begun. */
const ATTACH_MS = 60
const boot = JSON.parse(process.env.LATE_BOOT ?? "{}") as { host?: object }
if (engine === "webkit") Object.assign(process.env, { __EGL_VENDOR_LIBRARY_FILENAMES: "/usr/share/glvnd/egl_vendor.d/50_mesa.json", LIBGL_ALWAYS_SOFTWARE: "1" })
const note = (sample: object): void => appendFileSync(out, `${JSON.stringify({ engine, load: loadavg()[0], ...sample })}\n`)

/** All processes that this one has started, and those that they have. */
function descendants(): number[] {
  const parents = new Map<number, number>()
  for (const name of readdirSync("/proc")) {
    if (!/^\d+$/.test(name)) continue
    try {
      const stat = readFileSync(`/proc/${name}/stat`, "latin1")
      parents.set(Number(name), Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]))
    } catch {
      // It has just ended.
    }
  }
  const isOurs = (pid: number): boolean => {
    for (let at = parents.get(pid); at; at = parents.get(at)) if (at === process.pid) return true
    return false
  }
  return Array.from(parents.keys()).filter(isOurs)
}
const loop = (body: string, turns: number): string => `i=0; while [ $i -lt ${turns} ]; do ${body}; i=$((i+1)); done; echo 0 wrong`
/** `times` as many of a case as its smaller number says. */
async function work({ name, lab }: Pick<Side, "name" | "lab">, which: string, times: number): Promise<void> {
  const { few, script } = CASES[which]!
  const { out: text, err, status } = await lab.call<Result>("sh", script ? loop(script, few * times) : `core cost ${few * times} 1 ${which}`)
  if (status !== 0 || err || !text.endsWith("0 wrong\n")) throw new Error(`${name}: ${text} ${err}`)
}
/** What the side's processes do during `work`, by counter. */
async function counted({ pids }: Side, work: () => Promise<void>): Promise<number[]> {
  const perf = Bun.spawn(["perf", "stat", "-x,", "-e", Object.values(COUNTERS).join(","), "-p", pids.join(",")], { stderr: "pipe", stdout: "ignore" })
  await Bun.sleep(ATTACH_MS)
  await work()
  perf.kill("SIGINT")
  const lines = (await new Response(perf.stderr).text()).trim().split("\n")
  await perf.exited
  const counts = Object.values(COUNTERS).map((counter) => Number(lines.find((line) => line.includes(counter))?.split(",")[0]))
  if (counts.some((count) => !(count > 0))) throw new Error(`perf: ${lines.join(" ")}`)
  return counts
}

const sides: Side[] = []
let bad = 0
try {
  for (const argument of named) {
    const [name, directory] = argument.split("=") as [string, string]
    const before = new Set(descendants())
    const lab = await openLab(engine, { dist: `${directory}/dist`, programs: `${directory}/programs`, own: { page: "", guests: ["core.wasm"] } })
    await lab.call("boot", { ...boot, host: { spread: "none", ...boot.host } })
    const side = { name, lab, commit: (await Bun.file(`${directory}/commit.txt`).text()).trim(), pids: descendants().filter((pid) => !before.has(pid)) }
    await lab.call("sh", `mkdir /tmp/many /tmp/none; ${loop("echo hello >/tmp/many/$i", 200)}`)
    for (const which of wanted) await work(side, which, WARM)
    sides.push(side)
  }
  const end = performance.now() + Number(seconds) * 1000
  for (let round = 0; performance.now() < end || round < 2; round++) {
    for (const which of wanted) {
      for (const side of round % 2 ? sides : sides.toReversed()) {
        const few = await counted(side, () => work(side, which, 1))
        const many = await counted(side, () => work(side, which, MANY))
        for (const [i, part] of Object.keys(COUNTERS).entries()) note({ part, side: side.name, case: which, value: (many[i]! - few[i]!) / ((MANY - 1) * CASES[which]!.few) })
      }
    }
  }
  note({ versions: sides.map(({ name, commit, lab }) => [name, commit, lab.version]), boot, at: new Date().toISOString() })
} catch (error) {
  bad = 1
  console.log(engine, "FAILED", String(error).slice(0, 3000))
}
await Promise.race([Promise.all(sides.map(({ lab }) => lab.close())), Bun.sleep(5000)])
process.exit(bad)
