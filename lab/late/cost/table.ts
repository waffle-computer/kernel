/**
 * Tables of what `measure.ts` wrote. Usage: bun table.ts FILE.jsonl... Every side against the first. With several launches of
 * the browser: the middle one of their differences, and the smallest and the largest. Else the middle 95% of 2,000 draws.
 */
interface Sample { readonly engine: string; readonly part: string; readonly launch?: number; readonly load: number; readonly side?: string; readonly case: string; readonly value: number; readonly versions?: readonly (readonly [name: string, commit: string, engine: string])[] }
const DRAWS = 2000
const samples: Sample[] = []
for (const file of process.argv.slice(2)) for (const line of (await Bun.file(file).text()).trim().split("\n")) samples.push(JSON.parse(line) as Sample)

const at = (list: readonly number[], share: number): number => list.toSorted((a, b) => a - b)[Math.min(list.length - 1, Math.floor(list.length * share))]!
const median = (list: readonly number[]): number => at(list, 0.5)
/** The same draws in every run. */
let state = 1
const random = (): number => ((state = Math.imul(state, 48271) >>> 0) % 65521) / 65521
const draw = (list: readonly number[]): number[] => Array.from(list, () => list[Math.floor(random() * list.length)]!)
const percent = (ratio: number): string => `${ratio >= 1 ? "+" : ""}${((ratio - 1) * 100).toFixed(1)}%`
function against(first: readonly number[], other: readonly number[]): string {
  const found = Array.from({ length: DRAWS }, () => median(draw(other)) / median(draw(first)))
  return `${percent(median(other) / median(first))} (${percent(at(found, 0.025))} to ${percent(at(found, 0.975))})`
}
const valuesOf = (list: readonly Sample[]): number[] => list.map(({ value }) => value)
const inLaunch = (list: readonly Sample[], launch: number): number => median(list.filter((sample) => sample.launch === launch).map(({ value }) => value))
function byLaunch(first: readonly Sample[], other: readonly Sample[], launches: readonly number[]): string {
  const ratios = launches.map((launch) => inLaunch(other, launch) / inLaunch(first, launch))
  return `${percent(median(ratios))} (${percent(Math.min(...ratios))} to ${percent(Math.max(...ratios))})`
}
/** In the order in which the run named them. */
const order = samples.flatMap(({ versions = [] }) => versions.map(([name]) => name))
const groups = Map.groupBy(samples.filter(({ side }) => side), ({ engine, part }) => `${engine}, ${part}`)
for (const [title, list] of groups) {
  const loads = list.map(({ load }) => load)
  const sides = Array.from(new Set(list.map(({ side }) => side!))).toSorted((a, b) => order.indexOf(a) - order.indexOf(b))
  console.log(`\n### ${title}, load ${Math.min(...loads).toFixed(1)} to ${Math.max(...loads).toFixed(1)}\n\n| ns | samples | ${sides.join(" | ")} |\n| --- |${" ---: |".repeat(sides.length + 1)}`)
  for (const [name, all] of Map.groupBy(list, (sample) => sample.case)) {
    const launches = Array.from(new Set(all.map(({ launch = 0 }) => launch)))
    const owns = sides.map((side) => all.filter((sample) => sample.side === side))
    const compared = (own: readonly Sample[]): string => (launches.length > 1 ? byLaunch(owns[0]!, own, launches) : against(valuesOf(owns[0]!), valuesOf(own)))
    const cells = owns.map((own, i) => `${median(valuesOf(own)).toFixed(0)}${i === 0 ? "" : `, ${compared(own)}`}`)
    console.log(`| ${name} | ${owns[0]!.length} | ${cells.join(" | ")} |`)
  }
}
export {}
