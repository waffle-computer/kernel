/**
 * Tables of what `measure.ts` wrote. Usage: bun measure-table.ts FILE.jsonl... [--json]
 * Ranges are the middle 95% of 2,000 draws of whole samples with replacement.
 */
interface Sample {
  readonly engine: string; readonly part: string; readonly load: number; readonly side: string; readonly case: string
  readonly ms?: number; readonly ns?: number
  readonly kind?: string; readonly again?: number; readonly commands?: number; readonly seen?: Readonly<Record<string, number>>
}
const DRAWS = 2000
const samples: Sample[] = []
for (const file of process.argv.slice(2)) for (const line of (await Bun.file(file).text()).trim().split("\n")) samples.push(JSON.parse(line) as Sample)

const at = (list: readonly number[], share: number): number => list.toSorted((a, b) => a - b)[Math.min(list.length - 1, Math.floor(list.length * share))]!
const median = (list: readonly number[]): number => at(list, 0.5)
/** The same draws in every run. */
let state = 1
const random = (): number => ((state = Math.imul(state, 48271) >>> 0) % 65521) / 65521
const draw = (list: readonly number[]): number[] => Array.from(list, () => list[Math.floor(random() * list.length)]!)
function range(work: () => number): string {
  const found = Array.from({ length: DRAWS }, work)
  return `${show(at(found, 0.025))} to ${show(at(found, 0.975))}`
}
const show = (value: number): string => (Math.abs(value) >= 100 ? value.toFixed(0) : Math.abs(value) >= 10 ? value.toFixed(1) : value.toFixed(3))
function groups<T>(list: readonly T[], key: (item: T) => string): Map<string, T[]> {
  const found = new Map<string, T[]>()
  for (const item of list) found.set(key(item), (found.get(key(item)) ?? []).concat(item))
  return found
}
function print(title: string, head: readonly string[], rows: readonly (readonly string[])[]): void {
  console.log(`\n### ${title}\n\n| ${head.join(" | ")} |\n|${head.map(() => " --- |").join("")}`)
  for (const row of rows) console.log(`| ${row.join(" | ")} |`)
}

const measured = samples.filter(({ side }) => side)
for (const [title, list] of groups(measured, ({ engine, part }) => `${engine}, ${part}`)) {
  const loads = list.map(({ load }) => load)
  console.log(`\n## ${title}\n\nLoad ${Math.min(...loads).toFixed(1)} to ${Math.max(...loads).toFixed(1)}, ${list.length} samples.`)
  if (list[0]!.kind) inside(list)
  else plain(list)
}

/** One row per case, one column per side: median, p95 and how many. */
function plain(list: readonly Sample[]): void {
  const sides = Array.from(new Set(list.map(({ side }) => side)))
  const value = (sample: Sample): number => sample.ns ?? sample.ms!
  print(list[0]!.ns === undefined ? "Milliseconds: median / p95 (samples)" : "Nanoseconds per turn: median / p95 (samples)", ["", ...sides], Array.from(groups(list, (sample) => sample.case), ([name, all]) =>
    [name].concat(sides.map((side) => {
      const own = all.filter((sample) => sample.side === side).map(value)
      return own.length > 0 ? `${show(median(own))} / ${show(at(own, 0.95))} (${own.length})` : ""
    }))))
  if (!sides.includes("ts")) return
  const others = sides.filter((side) => side !== "ts")
  print("Median against `ts`, with its range", ["", ...others], Array.from(groups(list, (sample) => sample.case), ([name, all]) => {
    const own = (side: string): number[] => all.filter((sample) => sample.side === side).map(value)
    const base = own("ts")
    return [name].concat(others.map((side) => {
      const other = own(side)
      return other.length > 0 ? `${show(median(other) / median(base))} (${range(() => median(draw(other)) / median(draw(base)))})` : ""
    }))
  }))
}

/** What the calls of one command cost: the slope of its time over how often they are made again, times how many it makes. */
function inside(list: readonly Sample[]): void {
  const sides = Array.from(new Set(list.map(({ side }) => side)))
  const points = Array.from(new Set(list.map(({ again }) => again!))).toSorted((a, b) => a - b) as [number, number, number]
  const rows: string[][] = []
  const ratios: string[][] = []
  for (const [title, all] of groups(list, (sample) => `${sample.case}, ${sample.kind}`)) {
    const times = new Map(sides.map((side) => [side, points.map((again) => all.filter((sample) => sample.side === side && sample.again === again).map(({ ms, commands }) => (ms! * 1000) / commands!))]))
    /** Microseconds per command for one more of each call, between two of the points. */
    const slope = (side: string, from: number, to: number, pick = (values: readonly number[]): readonly number[] => values): number => {
      const own = times.get(side)!
      return (median(pick(own[to]!)) - median(pick(own[from]!))) / (points[to]! - points[from]!)
    }
    const { kind, seen, commands } = all.at(-1)!
    const made = (kind === "all" ? ["open", "dup", "stat", "mask"] : [kind!]).map((name) => `${show(seen![name]! / commands!)} ${name}`).join(", ")
    rows.push([title, made].concat(sides.map((side) => `${show(slope(side, 0, 2))} (${range(() => slope(side, 0, 2, draw))}); ${show(slope(side, 0, 1))}`)))
    ratios.push([title].concat(sides.filter((side) => side !== "rust").map((side) => `${show(slope(side, 0, 2) / slope("rust", 0, 2))} (${range(() => slope(side, 0, 2, draw) / slope("rust", 0, 2, draw))})`)))
  }
  print("Microseconds of one command that go to these calls (range); the same from fewer repeats", ["", "calls in one command", ...sides], rows)
  print("Times the cost of Rust", ["", ...sides.filter((side) => side !== "rust")], ratios)
}
export {}
