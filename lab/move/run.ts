/**
 * Run main's C test programs on the new kernel, each in a Bun process of its own, and compare with what Linux prints.
 * Usage: bun run.ts [--main] [--json FILE] [GROUP or NAME]...
 * With --main they run on today's kernel instead.
 */
import { existsSync, readFileSync } from "node:fs"
import { availableParallelism } from "node:os"
import { type Fixture, fixtures, Group, WAFFLE } from "./fixtures.ts"
import type { Outcome } from "./kernel.ts"
import { BUILT } from "./places.ts"

const args = process.argv.slice(2)
const onMain = args[0] === "--main" && args.shift() !== undefined
const HANG_MS = 12_000
export enum Verdict {
  Pass = "pass",
  Fail = "fail",
  Hang = "hang",
  Crash = "crash",
  NotBuilt = "not built",
}
export interface Row {
  readonly name: string
  readonly group: string
  readonly verdict: Verdict
  /** Lines of the expected output that came, in order, and how many there are. */
  readonly lines: number
  readonly of: number
  /** Imports that the lab answers with ENOSYS. */
  readonly missing: readonly string[]
  readonly note: string
  readonly outcome?: Outcome
}

/** Where the lab's kernel has its imports. Those of `terminals` are there with `lab/terminals/main-c.ts` loaded first. */
const SOURCES = [
  "packages/waffle/kernel/abi/imports.ts", "packages/waffle/kernel/calls/imports.ts", "packages/waffle/kernel/calls/more-imports.ts",
  "packages/waffle/kernel/threads/imports.ts", "lab/terminals/event-calls.ts", "lab/terminals/fifo-calls.ts", "lab/terminals/lock-calls.ts",
  "lab/terminals/socket-calls.ts", "lab/terminals/terminal-calls.ts",
]
/** Every import that the lab's kernel has. The sources name each one once, as a key. */
const known = new Set(
  SOURCES.flatMap((file) =>
    Array.from(readFileSync(`${import.meta.dir}/../../${file}`, "utf8").matchAll(/"((?:runtime_\w+|wasi_snapshot_preview1|wasi)\.[\w-]+)"/g), (match) => match[1]!),
  ),
)
const missingOf = (module: WebAssembly.Module): string[] =>
  WebAssembly.Module.imports(module).filter(({ kind }) => kind === "function").map(({ module: space, name }) => `${space}.${name}`).filter((name) => !known.has(name)).sort()

/** How many lines of `expected` are in `got`, in the same order. */
function sharedLines(expected: readonly string[], got: readonly string[]): number {
  let last = new Uint32Array(got.length + 1)
  for (const line of expected) {
    const next = new Uint32Array(got.length + 1)
    for (let i = 0; i < got.length; i++) next[i + 1] = line === got[i] ? last[i]! + 1 : Math.max(last[i + 1]!, next[i]!)
    last = next
  }
  return last[got.length]!
}
const linesOf = (text: string): string[] => text.split("\n").filter((line) => line !== "")

async function test(fixture: Fixture): Promise<Row> {
  const { name, group, expected, match } = fixture
  const base = { name, group, lines: 0, of: 0, missing: [] as string[], note: "" }
  const file = `${BUILT}/${name}.wasm`
  if (!existsSync(file)) return { ...base, verdict: Verdict.NotBuilt }
  const missing = missingOf(new WebAssembly.Module(readFileSync(file)))
  const want = expected ? readFileSync(expected, "utf8") : ""
  const of = linesOf(want).length
  const child = Bun.spawn([process.execPath, `${import.meta.dir}/${onMain ? "main" : "kernel"}.ts`, name], { stdout: "pipe", stderr: "pipe" })
  let hung = false
  const timer = setTimeout(() => {
    hung = true
    child.kill("SIGKILL")
  }, HANG_MS)
  const [stdout, stderr] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()])
  await child.exited
  clearTimeout(timer)
  if (hung) return { ...base, of, missing, verdict: Verdict.Hang, note: stderr.trim().slice(-300) }
  let outcome: Outcome
  try {
    outcome = JSON.parse(stdout) as Outcome
  } catch {
    return { ...base, of, missing, verdict: Verdict.Crash, note: (stderr || stdout).trim().slice(0, 400) }
  }
  const lines = sharedLines(linesOf(want), linesOf(outcome.out))
  const right = outcome.code === 0 && outcome.signal === 0 && (!expected || outcome.out === want) && (!match || outcome.out.includes(match))
  const passed = (right || (match !== undefined && name.endsWith("abort") && outcome.out.includes(match))) && outcome.wrong.length === 0
  const note = passed ? "" : firstDifference(want, outcome)
  return { ...base, of, lines, missing, note, outcome, verdict: passed ? Verdict.Pass : Verdict.Fail }
}
function firstDifference(want: string, { out, err, code, signal, wrong }: Outcome): string {
  const end = signal ? `signal ${signal}` : `exit ${code}`
  const got = out.split("\n")
  const at = want ? want.split("\n").findIndex((line, i) => line !== got[i]) : -1
  const line = at < 0 ? "" : ` line ${at + 1}: want ${JSON.stringify(want.split("\n")[at])} got ${JSON.stringify(got[at] ?? "")}`
  return `${end}${line} ${err.trim().split("\n").slice(0, 2).join(" / ").slice(0, 200)}${wrong.length ? ` audit: ${wrong.slice(0, 2).join("; ")}` : ""}`.trim()
}

const json = args[0] === "--json" ? args.splice(0, 2)[1] : undefined
const chosen = fixtures().filter(({ name, group }) => (args.length === 0 && group !== Group.Own) || args.includes(name) || args.includes(group))
const rows: Row[] = []
const queue = chosen.values()
await Promise.all(Array.from({ length: Math.min(8, availableParallelism()) }, async () => {
  for (const fixture of queue) rows.push(await test(fixture))
}))
rows.sort((a, b) => a.group.localeCompare(b.group) || a.name.localeCompare(b.name))
for (const { name, verdict, lines, of, missing, note } of rows) {
  if (verdict === Verdict.Pass) continue
  console.log(`${verdict.padEnd(13)} ${name.padEnd(30)} ${of ? `${lines}/${of}` : ""} ${note} ${missing.length ? `[no ${missing.join(" ")}]` : ""}`.replaceAll(WAFFLE, ""))
}
for (const group of new Set(rows.map((row) => row.group))) {
  const mine = rows.filter((row) => row.group === group)
  const count = Object.values(Verdict).map((verdict) => [verdict, mine.filter((row) => row.verdict === verdict).length] as const).filter(([, n]) => n > 0)
  const tested = mine.filter((row) => row.verdict !== Verdict.NotBuilt)
  console.log(`${group}: ${count.map(([verdict, n]) => `${n} ${verdict}`).join(", ")}; lines ${tested.reduce((sum, row) => sum + row.lines, 0)} of ${tested.reduce((sum, row) => sum + row.of, 0)}`)
}
if (json) await Bun.write(json, JSON.stringify(rows, null, 1))
