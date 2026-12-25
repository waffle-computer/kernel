/** How long one call takes over a lane, for two commits side by side, and without a lane. */
import { KernelPage } from "../runner/kernel-page.ts"
import type { TestRun } from "../runner/test-run.ts"
import { join } from "node:path"
import { buildSide, HERE, type Side } from "../speed/sides.ts"

/** The calls that `costs.c` times, with how many one batch has. */
const CALLS = {
  pid: 4000,
  stat: 2000,
  open: 1000,
  read4k: 2000,
  read64k: 1000,
  read1m: 100,
  pipe: 1000,
  round: 500,
  child: 10,
} as const
const BATCHES = 5
/** A multiple of the number of ways, so that each is equally often the first. */
const ROUNDS = 12
const BEFORE = /^before=(.+)$/
/** Such as `only=stat,pipe`. */
const ONLY = /^only=(.+)$/
const LEFT_LINES = 5
const MICROSECONDS = 1000
const FILE = "/work/large"
const LANES = ["costs-lane"]

interface Way {
  readonly title: string
  readonly page: KernelPage
  readonly program: string
}
const median = (all: readonly number[]): number =>
  all.toSorted((a, b) => a - b)[Math.floor(all.length / 2)]!

/** Asked for with `lanes ENGINE new costs before=COMMIT`. */
export async function measureCosts(run: TestRun): Promise<void> {
  const before = run.plan.wanted.flatMap((word) => BEFORE.exec(word)?.[1] ?? [])
  const names = before.concat(HERE)
  const sides = await Promise.all(
    names.map((name, at) => buildSide(name, join(run.plan.folder, `lane-side-${at}`))),
  )
  const pages: KernelPage[] = []
  for (const side of sides) pages.push(await open(run, side))
  const ways = sides
    .map(({ name }, at): Way => ({ title: name.slice(0, 8), page: pages[at]!, program: LANES[0]! }))
    .concat({ title: "no lane", page: pages.at(-1)!, program: "costs" })
  const rows: string[] = []
  const only = run.plan.wanted.flatMap((word) => ONLY.exec(word)?.[1]?.split(",") ?? [])
  for (const [call, count] of Object.entries(CALLS))
    if (only.length === 0 || only.includes(call)) rows.push(await row(ways, call, count))
  // A page that says nothing leaves no file.
  const file = Bun.file(run.plan.log)
  const log = (await file.exists()) ? await file.text() : ""
  rows.push(
    Array.from(new Set(log.match(/lane: \d+ calls left/g)))
      .slice(0, LEFT_LINES)
      .join(", "),
  )
  const head = ways.map(({ title }) => title.padStart(12)).join("")
  run.note(
    [`microseconds of one call in ${run.plan.engine}`, `          ${head}`].concat(rows).join("\n"),
  )
}
async function open(run: TestRun, side: Side): Promise<KernelPage> {
  const page = await KernelPage.open(run, { site: side.site, folder: side.folder })
  await page.boot({ workers: 3, warm: 2, runners: 2, host: { lanes: LANES } })
  await page.sh(`head -c 1048576 /dev/zero > ${FILE}`)
  return page
}
/** The ways take turns, so other work on the computer meets all of them. In a fixed order, the same code was up to a fifth slower when it always came second. */
async function row(ways: readonly Way[], call: string, count: number): Promise<string> {
  const times = ways.map((): number[] => [])
  for (let round = 0; round < ROUNDS; round++)
    for (let turn = 0; turn < ways.length; turn++) {
      const at = (round + turn) % ways.length
      const { page, program } = ways[at]!
      const { out, err, status } = await page.sh(`${program} ${call} ${count} ${BATCHES} ${FILE}`)
      if (status !== 0) throw new Error(`${program} ${call}: ${err}`)
      // The first batch is for the engine to compile it.
      times[at]!.push(...out.trim().split("\n").slice(1).map(Number))
    }
  const cells = times.map((all) => (median(all) * MICROSECONDS).toFixed(2).padStart(12))
  return `${call.padEnd(10)}${cells.join("")}`
}
