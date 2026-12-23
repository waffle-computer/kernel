/** Turn the raw JSON files into Markdown tables. Usage: bun table.ts MACHINE=RAW_DIR... > NUMBERS.md */
import { existsSync, readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { Phase } from "./phases.ts"

const ENGINES = ["chromium", "firefox", "webkit"]
let dir = ""
let files: Raw[] = []

interface Row {
  readonly [key: string]: any
}
interface Raw {
  readonly file: string
  readonly engine: string
  readonly version: string
  readonly part: string
  readonly date: string
  readonly rows: readonly Row[]
}
const read = (from: string): Raw[] => readdirSync(from).filter((name) => name.endsWith(".json")).toSorted()
  .map((file) => ({ file, ...JSON.parse(readFileSync(join(from, file), "utf8")) }))

const sorted = (list: readonly number[]): number[] => list.toSorted((a, b) => a - b)
function median(list: readonly number[]): number {
  const s = sorted(list)
  const mid = s.length >> 1
  return s.length % 2 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2
}
const p95 = (list: readonly number[]): number => sorted(list)[Math.min(list.length - 1, Math.ceil(list.length * 0.95) - 1)]!
const ms = (value: number): string => (value < 10 ? value.toFixed(3) : value.toFixed(1))
const cell = (list: readonly number[] | undefined): string => (list?.length ? `${ms(median(list))} / ${ms(p95(list))} (${list.length})` : "")

function table(head: readonly string[], rows: readonly (readonly string[])[]): void {
  console.log(`| ${head.join(" | ")} |\n| ${head.map((_, i) => (i ? "---:" : "---")).join(" | ")} |`)
  for (const row of rows) console.log(`| ${row.join(" | ").trim().replaceAll("\n", ", ")} |`)
  console.log("")
}
const loads = (rows: readonly Row[]): string => {
  const list = rows.flatMap((r) => [r.load].flat()).map(Number).filter(Number.isFinite)
  return list.length ? `${Math.min(...list).toFixed(0)} to ${Math.max(...list).toFixed(0)}` : "not recorded"
}

function sources(): void {
  console.log("## Files\n")
  table(["File", "Engine", "Version", "Part", "Load", "Time (UTC)"], files.map((f) => [f.file, f.engine, f.version, f.part, loads(f.rows), f.date.slice(0, 16)]))
}
function commands(raw: Raw): void {
  const rows = raw.rows.filter((r) => r.batches)
  console.log(`## One command: ${raw.file}\n\nMilliseconds per command, median / p95 (batches).\n`)
  const names = Array.from(new Set(rows.map((r) => r.command as string)))
  const find = (way: string, command: string): Row | undefined => rows.find((r) => r.way === way && r.command === command)
  const ways = Array.from(new Set(rows.map((r) => r.way as string)))
  table(["Way"].concat(names), ways.map((way) => [way].concat(names.map((name) => cell(find(way, name)?.batches)))))
  const phased = rows.filter((r) => r.phasesUs && r.command === "clear")
  if (!phased.length) return
  console.log("Where the time of one `clear` goes, in microseconds:\n")
  const phases = Object.values(Phase).filter((name) => typeof name === "string") as string[]
  table(["Part"].concat(phased.map((r) => r.way)), phases.map((phase) => [phase].concat(phased.map((r) => String(r.phasesUs[phase])))))
}
/** The brief's parts of a command, as sums of measured phases. */
const PARTS: Readonly<Record<string, readonly Phase[]>> = {
  "shell's own loop": [Phase.SHELL],
  fork: [Phase.UNWIND, Phase.COPY, Phase.CHILD, Phase.CHILD_WORK, Phase.RESTORE, Phase.PARENT],
  exec: [Phase.EXEC, Phase.LEAVE, Phase.INSTANCE, Phase.ENTER],
  run: [Phase.RUN],
  exit: [Phase.EXIT, Phase.LEFT],
  "wait, and clearing the returned memory": [Phase.WAIT],
}
const BEST = "borrowed instance, lent memory"
function parts(list: readonly Raw[]): void {
  const rows = list.flatMap((f) => f.rows.filter((r) => r.way === BEST && r.phasesUs).map((r) => ({ name: `${f.engine}, ${r.command}`, us: r.phasesUs as Record<string, number> })))
  if (!rows.length) return
  const sum = (us: Record<string, number>, phases: readonly Phase[]): number => phases.reduce((total, phase) => total + us[Phase[phase]!]!, 0)
  console.log(`## Where one command's time goes\n\nMicroseconds, ${BEST}.\n`)
  table(["Part"].concat(rows.map((r) => r.name)), Object.entries(PARTS).map(([name, phases]) => [name].concat(rows.map((r) => sum(r.us, phases).toFixed(0))))
    .concat([["sum"].concat(rows.map((r) => sum(r.us, Object.values(PARTS).flat()).toFixed(0)))]))
}
function imports(list: readonly Raw[]): void {
  if (!list.length) return
  console.log("## One import call\n\nNanoseconds per call, median / p95.\n")
  const keys = Array.from(new Set(list.flatMap((f) => f.rows.filter((r) => r.way).map((r) => `${r.way}, ${r.arity} arguments`))))
  const at = (f: Raw, key: string): string => {
    const row = f.rows.find((r) => `${r.way}, ${r.arity} arguments` === key)
    return row ? `${row.medianNs.toFixed(1)} / ${row.p95Ns.toFixed(1)}` : ""
  }
  table(["Way"].concat(list.map((f) => f.engine)), keys.map((key) => [key].concat(list.map((f) => at(f, key)))))
}
function storm(list: readonly Raw[]): void {
  if (!list.length) return
  console.log("## Many commands without a pause\n")
  table(["Engine", "Memories", "Commands", "Median ms", "Slowest 500, ms per command", "Memories made", "Memories lent", "Error"], list.flatMap((f) => f.rows.filter((r) => r.steps).map((r) => [
    f.engine, r.pooled ? "lent again" : "new each time", String(r.commands), ms(median(r.steps)), ms(Math.max(...r.steps)), String(r.memories.made), String(r.memories.lent), r.error ?? "none",
  ])))
}
function abuse(list: readonly Raw[]): void {
  if (!list.length) return
  console.log("## Programs that misbehave\n")
  const runs = list.flatMap((f) => f.rows.filter((r) => r.faults).map((r) => ({ engine: f.engine, r })))
  const name = ({ engine, r }: { engine: string; r: Row }): string => `${engine}, ${r.meteredCalls ? "calls counted" : "calls not counted"}`
  const first = runs[0]?.r
  if (!first) return
  table(["Script"].concat(runs.map(name)), first.faults.map((fault: Row, i: number) => [`\`${fault.script.replaceAll("|", "\\|")}\``].concat(runs.map(({ r }) => (r.faults[i].right ? "right" : `wrong: ${r.faults[i].out}`)))))
  console.log("Ctrl-C to the end of the program, milliseconds:\n")
  table(["Program"].concat(runs.map(name)), Object.keys(first.interrupts).map((key) => [key].concat(runs.map(({ r }) => `${r.interrupts[key].status}, ${ms(r.interrupts[key].ms)}`))))
  console.log("Beside a program that never stops, milliseconds: a neighbour's `clear` median, its longest, the longest a page message waited, and the latest a timer fired.\n")
  table(["Program"].concat(runs.map(name)), first.neighbours.map((n: Row, i: number) => [n.guest].concat(runs.map(({ r }) => `${ms(median(r.neighbours[i].runsMs))}, ${ms(r.neighbours[i].longestMs)}, ${ms(r.neighbours[i].turnMs)}, ${r.neighbours[i].timerLateMs === undefined ? "not measured" : ms(r.neighbours[i].timerLateMs)}`))))
  console.log("Growing a program's memory:\n")
  table(["Engine", "MiB", "Printed", "Status", "ms"], list.flatMap((f) => f.rows.filter((r) => r.mib).map((r) => [f.engine, String(r.mib), String(r.out).trim(), String(r.status), ms(r.ms)])))
}
function live(list: readonly Raw[]): void {
  if (!list.length) return
  console.log("## How many programs can be alive in one page\n")
  table(["Engine", "Alive", "Asked for", "A pipeline beside them", "After they ended", "Processes left"], list.flatMap((f) => f.rows.filter((r) => r.asked).map((r) => [f.engine, String(r.alive), String(r.asked), r.beside.slice(0, 80), r.after, String(r.left)])))
}
function depth(list: readonly Raw[]): void {
  if (!list.length) return
  console.log("## How many calls deep a program can go\n\nPages in which the program finished, on its first run / after 20 runs.\n")
  const STACKS = { jspi: "JSPI stack", own: "Worker's own stack" }
  const depths = Array.from(new Set(list.flatMap((f) => f.rows.map((r) => r.depth as number))))
  const columns = list.flatMap((f) => Object.entries(STACKS).map(([stack, label]) => ({ f, stack, label: `${f.engine}, ${label}` })))
  table(["Calls"].concat(columns.map((c) => c.label)), depths.map((calls) => [String(calls)].concat(columns.map(({ f, stack }) => {
    const row = f.rows.find((r) => r.stack === stack && r.depth === calls)
    return row ? `${row.cold}, ${row.warm} of ${row.pages}` : ""
  }))))
}
interface Session {
  readonly target: string
  readonly version?: string
  readonly commit?: string
  readonly before?: { load1: number }
  readonly load1?: number
  readonly failed?: string
  readonly wrong?: Record<string, string>
  readonly report?: { cases?: Record<string, { status: string; samplesMs: number[]; reason?: string }> }
}
function scoreboard(engine: string): void {
  const path = join(dir, `scoreboard-${engine}`, "sessions.jsonl")
  if (!existsSync(path)) return
  const sessions = readFileSync(path, "utf8").trim().split("\n").map((line) => JSON.parse(line) as Session).filter((session) => session.target)
  console.log(`## The scoreboard's cases in ${engine}\n\nMilliseconds, median / p95 (samples). Load ${sessions.map((s) => `${s.target} ${(s.before?.load1 ?? s.load1 ?? Number.NaN).toFixed(0)}`).join(", ")}. Version ${sessions[0]?.version ?? "not recorded"}.\n`)
  const ids = Array.from(new Set(sessions.flatMap((s) => Object.keys(s.report?.cases ?? {}))))
  table(["Case"].concat(sessions.map((s) => s.target)), ids.map((id) => [id].concat(sessions.map((s) => {
    const row = s.report?.cases?.[id]
    if (!row) return s.failed ? "failed" : ""
    if (s.wrong?.[id]) return `wrong: ${s.wrong[id]!.slice(0, 40)}`
    return row.status === "ok" ? cell(row.samplesMs) : `${row.status}: ${(row.reason ?? "").slice(0, 60)}`
  }))))
}

const part = (name: string): Raw[] => files.filter((f) => f.part === name)
console.log("# All numbers of `home`\n\nGenerated by `lab/home/table.ts` from `raw/`.\n")
for (const arg of process.argv.slice(2)) {
  const [machine, from] = arg.split("=") as [string, string]
  dir = from
  files = read(from)
  console.log(`# ${machine}\n`)
  sources()
  parts(part("commands"))
  for (const raw of part("commands")) commands(raw)
  imports(part("imports"))
  storm(part("storm"))
  abuse(part("abuse"))
  live(part("live"))
  depth(part("depth"))
  for (const engine of ENGINES) scoreboard(engine)
}
