/** What the memory behind a window takes from an engine: address space, and in WebKit one of its few fast places. */
import { existsSync, readFileSync } from "node:fs"
import { readFile } from "node:fs/promises"
import { join } from "node:path"
import { processesOf } from "../runner/folder.ts"
import { KernelPage } from "../runner/kernel-page.ts"
import { Engine } from "../runner/names.ts"
import type { TestRun } from "../runner/test-run.ts"
import { buildSide, HERE, type Side } from "../speed/sides.ts"

const GIB = 2 ** 30
const KB = 1024
const EACH = 12
/** Far more than there will be lanes. */
const MOST = 150
/** In the page: what one window is made of. */
const KINDS = ["buffer", "shared", "private", "large"] as const
type Kind = (typeof KINDS)[number]
const BEFORE = /^before=(.+)$/

/** Runs in the page. Makes `count` more of a kind, keeps them, and answers how long each took, or how many there were at the first error. */
function makeMore([kind, count]: [Kind, number]): { ms: number[]; error?: string } {
  const PAGES = 2
  const LARGE = 4096
  const makers = {
    buffer: () => new SharedArrayBuffer(PAGES * 65536),
    shared: () => new WebAssembly.Memory({ initial: PAGES, maximum: PAGES, shared: true }),
    private: () => new WebAssembly.Memory({ initial: PAGES, maximum: PAGES }),
    large: () => new WebAssembly.Memory({ initial: PAGES, maximum: LARGE, shared: true }),
  }
  const all = globalThis as unknown as { kept?: unknown[] }
  const kept = (all.kept ??= [])
  const ms: number[] = []
  for (let i = 0; i < count; i++) {
    const from = performance.now()
    try {
      const made = makers[kind]()
      kept.push(
        made,
        new Uint8Array(made instanceof WebAssembly.Memory ? made.buffer : made).fill(1),
      )
    } catch (error) {
      return { ms, error: String(error) }
    }
    ms.push(performance.now() - from)
  }
  return { ms }
}
/** Bytes of address space of all processes of this browser. */
async function reserved(page: KernelPage): Promise<number> {
  const sizes = (await processesOf(page.tab.profile)).map(async (pid) => {
    const status = await readFile(`/proc/${pid}/status`, "latin1").catch(() => "")
    return Number(/VmSize:\s+(\d+)/.exec(status)?.[1] ?? 0) * KB
  })
  return (await Promise.all(sizes)).reduce((sum, size) => sum + size, 0)
}
/** What WebKit says with `JSC_logWasmMemory=1`: how many fast places are taken. */
function fastPlaces(run: TestRun): string {
  const { browserLog } = run.plan
  const text = existsSync(browserLog) ? readFileSync(browserLog, "utf8") : ""
  return (
    Array.from(text.matchAll(/fast memories =\s+(\d+)\/(\d+)/g))
      .at(-1)
      ?.slice(1)
      .join("/") ?? "no log"
  )
}
const close = (run: TestRun, page: KernelPage): Promise<unknown> =>
  run.lifecycle.closeContext(page.tab.context)
const round = (value: number): string => value.toFixed(3)

async function kinds(run: TestRun): Promise<void> {
  for (const kind of KINDS) {
    const page = await KernelPage.open(run)
    const rows: string[] = []
    let last = await reserved(page)
    for (let made = 1; made <= EACH; made++) {
      const { ms, error } = await page.tab.evaluate(makeMore, [kind, 1])
      const now = await reserved(page)
      rows.push(
        `${made}: ${error ?? `${round(ms[0]!)} ms`}, ${round((now - last) / GIB)} GiB more, places ${fastPlaces(run)}`,
      )
      last = now
    }
    const { ms, error } = await page.tab.evaluate(makeMore, [kind, MOST])
    rows.push(`and ${ms.length} more of ${MOST}, ${error ?? "no error"}`)
    run.note([`memories of the kind ${kind}`].concat(rows).join("\n"))
    await close(run, page)
  }
}

const LANE = ["cat"]
const SPARE = 2
const RUNNING = 3
const ROUNDS = 5
/** Six programs, as in PIPELINE.md, none of them behind a lane. */
const PIPELINE = "seq 5 | grep 3 | sort | head -n 5 | sort | wc -c"
/** Two programs that mostly compute, so it shows whether their memories have fast places. */
const PREPARE = "seq 60000 > /work/numbers"
const COMPUTE = "sort -r /work/numbers | sha256sum"
const LONG_PIPELINE = 10
const median = (all: readonly number[]): number =>
  all.toSorted((a, b) => a - b)[Math.floor(all.length / 2)]!

interface Seen {
  readonly times: Record<string, number>
  readonly places: string
}
/** A fresh page with some programs that wait behind lanes. Then other programs start. */
async function visit(run: TestRun, side: Side): Promise<Seen> {
  const page = await KernelPage.open(run, { site: side.site, folder: side.folder })
  try {
    await page.boot({ workers: 3, warm: 2, runners: SPARE, host: { lanes: LANE } })
    const booted = fastPlaces(run)
    for (let i = 0; i < RUNNING; i++) await page.call("begin", "sleep 1000 | cat")
    await Bun.sleep(LOOK_MS)
    const running = fastPlaces(run)
    const first = (await page.sh(PIPELINE)).ms
    const later: number[] = []
    for (let i = 0; i < LONG_PIPELINE; i++) later.push((await page.sh(PIPELINE)).ms)
    await page.sh(PREPARE)
    const compute = (await page.sh(COMPUTE)).ms
    const again = (await page.sh(COMPUTE)).ms
    return {
      times: {
        "first pipeline": first,
        "later ones": median(later),
        compute,
        "compute again": again,
      },
      places: `${booted} after the start, ${running} with ${RUNNING} programs behind lanes`,
    }
  } finally {
    await close(run, page)
  }
}
const LOOK_MS = 300
/** The sides take turns. `most` is how many fast places the browser may have. */
async function pressure(run: TestRun, sides: readonly Side[], most: number): Promise<void> {
  process.env.JSC_maxNumWasmFastMemories = String(most)
  const seen = sides.map((): Seen[] => [])
  for (let round = 0; round < ROUNDS; round++)
    for (let turn = 0; turn < sides.length; turn++) {
      const at = (round + turn) % sides.length
      seen[at]!.push(await visit(run, sides[at]!))
    }
  const rows = sides.map(({ name }, at) => {
    const all = seen[at]!
    const cells = Object.keys(all[0]!.times).map(
      (what) => `${what} ${median(all.map(({ times }) => times[what]!)).toFixed(1)} ms`,
    )
    return `${name.slice(0, 8)}: ${cells.join(", ")}; places ${all[0]!.places}`
  })
  run.note([`${most} fast places, medians of ${ROUNDS} fresh pages`].concat(rows).join("\n"))
}

const DESKTOP = 8
const PHONE = 3
/** Asked for with `lanes webkit new places before=COMMIT`, and `kinds` for the memories alone in any engine. */
export async function measurePlaces(run: TestRun): Promise<void> {
  const isWebKit = run.plan.engine === Engine.WebKit
  if (isWebKit) process.env.JSC_logWasmMemory = "1"
  if (run.plan.wanted.includes("kinds")) return kinds(run)
  if (!isWebKit) return
  const names = run.plan.wanted.flatMap((word) => BEFORE.exec(word)?.[1] ?? []).concat(HERE)
  const sides: Side[] = []
  for (const [at, name] of names.entries())
    sides.push(await buildSide(name, join(run.plan.folder, `place-side-${at}`)))
  for (const most of [DESKTOP, PHONE]) await pressure(run, sides, most)
}
