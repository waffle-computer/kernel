/** The result for people. */
import type { TestRun } from "../runner/test-run.ts"
import type { Compared, Comparison, Pair, Ratio } from "./comparison.ts"
import type { Side } from "./sides.ts"

const HEADS = ["", "before", "after", "CPU time", "time", "rounds", "", "would see"] as const
/** The first and the last word of each line begin on the left. */
const LEFT: ReadonlySet<number> = new Set([0, 6])

export function tableOf(
  comparison: Comparison,
  [before, after]: Pair<Side>,
  { version }: TestRun,
): string {
  const lines = [Array.from<string>(HEADS)].concat(comparison.rows.map(cellsOf))
  const widths = HEADS.map((_, at) => Math.max(...lines.map((line) => line[at]!.length)))
  const pad = (cell: string, at: number): string =>
    LEFT.has(at) ? cell.padEnd(widths[at]!) : cell.padStart(widths[at]!)
  const { seconds, loads, unknown } = comparison
  const title = `${shortName(before)} before, ${shortName(after)} after, in version ${version}`
  const load = loads.map((one) => one.toFixed(0)).join(" to ")
  const names = unknown.map(({ row }) => row.name).join("; ")
  const more = names ? [`Out of time, so ask again for these rows alone: ${names}`] : []
  return [title]
    .concat(
      lines.map((line) => line.map(pad).join("  ").trimEnd()),
      `${seconds.toFixed(0)} s, load ${load}`,
      more,
    )
    .join("\n")
}
/** So much of a commit's hash is enough. */
const HASH = 10
export const shortName = ({ name, isInRust }: Side): string =>
  `${name.slice(0, HASH)}${isInRust ? " in Rust" : ""}`
const cellsOf = (one: Compared): string[] => [
  one.row.name,
  timeOf(one.before),
  timeOf(one.after),
  ratioOf(one.used),
  ratioOf(one.passed),
  String(one.rounds),
  one.verdict,
  `${(100 * one.visible).toFixed(1)}%`,
]
const ratioOf = ({ ratio, error }: Ratio): string => `${ratio.toFixed(3)} ± ${error.toFixed(3)}`
const UNITS = [
  { name: "s", ms: 1000 },
  { name: "ms", ms: 1 },
  { name: "µs", ms: 1e-3 },
  { name: "ns", ms: 1e-6 },
] as const
function timeOf(ms: number): string {
  const unit = UNITS.find((one) => ms >= one.ms) ?? UNITS[3]
  return `${(ms / unit.ms).toPrecision(3)} ${unit.name}`
}
