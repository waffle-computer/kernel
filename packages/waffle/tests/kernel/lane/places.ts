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
/** Six programs, as in PIPELINE.md, none of them behind a lane. */
const PIPELINE = "seq 5 | grep 3 | sort | head -n 5 | sort | wc -c"
const PIPELINES = 40
const median = (all: readonly number[]): number =>
  all.toSorted((a, b) => a - b)[Math.floor(all.length / 2)]!

/** A system with spare Workers for lanes, and with more and more programs behind lanes that wait. */
async function system(run: TestRun, side: Side, runners: number, title: string): Promise<void> {
  const page = await KernelPage.open(run, { site: side.site, folder: side.folder })
  const empty = await reserved(page)
  await page.boot({ workers: 3, warm: 2, runners, host: { lanes: LANE } })
  const rows: string[] = []
  const first = await page.sh(PIPELINE)
  const say = async (what: string): Promise<void> => {
    const times: number[] = []
    for (let i = 0; i < PIPELINES; i++) times.push((await page.sh(PIPELINE)).ms)
    const more = ((await reserved(page)) - empty) / GIB
    rows.push(
      `${what}: a pipeline ${round(median(times))} ms, slowest ${round(Math.max(...times))}, ${round(more)} GiB, places ${fastPlaces(run)}`,
    )
  }
  await say(`first pipeline ${round(first.ms)} ms, no lane runs`)
  for (let running = 1; running <= 4; running++) {
    await page.call("begin", "sleep 1000 | cat")
    await Bun.sleep(300)
    await say(`${running} behind a lane`)
  }
  run.note([`${title}, ${runners} spare`].concat(rows).join("\n"))
  await close(run, page)
}

/** Asked for with `lanes ENGINE new places before=COMMIT`. */
export async function measurePlaces(run: TestRun): Promise<void> {
  if (run.plan.engine === Engine.WebKit) process.env.JSC_logWasmMemory = "1"
  await kinds(run)
  const before = run.plan.wanted.flatMap((word) => BEFORE.exec(word)?.[1] ?? [])
  const names = before.concat(HERE)
  const sides: Side[] = []
  for (const [at, name] of names.entries())
    sides.push(await buildSide(name, join(run.plan.folder, `place-side-${at}`)))
  for (const runners of [0, 2])
    for (const side of sides) await system(run, side, runners, side.name.slice(0, 8))
}
