/**
 * What a change of the core's Rust costs: the calls of `costs.ts`, each timed in two builds by turns. A build is a directory as
 * `build-kernel.ts` makes it, and the checkout that it was made in, as `DIRECTORY@CHECKOUT`. Without the second it is this checkout.
 * A checkout takes only modules of its own build, so two versions of the Rust code need two checkouts, and `bun run prepare` in each
 * before `build-kernel.ts`. This file, `costs.ts`, `caller.ts` and `rounds.ts` have to be the same in both. It runs in Bun. The
 * suite `costs` times one build in browsers.
 * `bun packages/waffle/tests/kernel/core/two-builds.ts BEFORE@CHECKOUT AFTER [PAIRS]`
 */
import { positiveCount } from "./counts.ts"
import { Core } from "./builds.ts"
import { type Times, timesOf } from "./costs.ts"

const median = (all: readonly number[]): number => all.toSorted((a, b) => a - b)[all.length >> 1]!
/** Whoever comes second in a process finds code that the first one has shaped, and is up to a quarter slower. So each gets its own. */
async function inItsOwnProcess(build: string): Promise<Times> {
  const [directory = "", checkout] = build.split("@")
  const script = checkout ? `${checkout}/${SCRIPT}` : import.meta.path
  const child = Bun.spawn([process.execPath, script, ONE, directory], {
    stderr: "inherit",
  })
  const said = await new Response(child.stdout).text()
  if ((await child.exited) !== 0)
    throw new Error(
      `${directory} can't be timed: ${said}\nIf another checkout has built it, name that too: ${directory}@CHECKOUT`,
    )
  return JSON.parse(said) as Times
}
const ONE = "--one"
const SCRIPT = "packages/waffle/tests/kernel/core/two-builds.ts"
const quarter = (all: readonly number[], of: number): number =>
  all.toSorted((a, b) => a - b)[Math.floor((all.length * of) / 4)]!

/** A table of both, in processes by turns. Who begins changes. */
async function twoBuilds(before: string, after: string, pairs: number): Promise<string> {
  const all: (readonly [Times, Times])[] = []
  for (let pair = 0; pair < pairs; pair++) {
    if (pair % 2 === 0) {
      const first = await inItsOwnProcess(before)
      all.push([first, await inItsOwnProcess(after)])
      continue
    }
    const first = await inItsOwnProcess(after)
    all.push([await inItsOwnProcess(before), first])
  }
  const lines = Object.keys(all[0]![0]).map((name) => {
    const ratios = all.map(([old, now]) => now[name]! / old[name]!)
    const times = [0, 1].map((side) => median(all.map((pair) => pair[side]![name]!)).toFixed(1))
    const [low, middle, high] = [1, 2, 3].map((of) => quarter(ratios, of).toFixed(3))
    return `| ${name} | ${times.join(" | ")} | ${middle} | ${low} to ${high} |`
  })
  return [
    "| ns | before | after | after by before | half of all pairs |",
    "| --- | ---: | ---: | ---: | ---: |",
  ]
    .concat(lines)
    .join("\n")
}
const [first, second, third = "20"] = process.argv.slice(2)
if (!first || !second)
  throw new Error("two builds, please: BEFORE[@CHECKOUT] AFTER[@CHECKOUT] [PAIRS]")
if (first === ONE) {
  const times = await timesOf(Core.RUST, async (path) => Bun.file(`${second}/${path}`).bytes())
  console.log(JSON.stringify(times))
} else console.log(await twoBuilds(first, second, positiveCount(third, "pair count")))
process.exit(0)
