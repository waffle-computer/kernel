/** Opens new pages of one kernel, and measures the rows in them. */
import type { ProgramRow, Ran, Run } from "../hosts/machine.ts"
import { MANIFEST } from "../hosts/programs.ts"
import { DASH, PROMPT } from "../../programs/case.ts"
import { TestPage } from "../runner/page.ts"
import { planned } from "../runner/plan.ts"
import type { TestRun } from "../runner/test-run.ts"
import { PROGRAMS, type Row, scriptOf, WARMING } from "./rows.ts"
import { isToday, type Side } from "./sides.ts"
import { childrenOf, usedSince, workerTimes } from "./worker-time.ts"

/** The global of the pages in `../hosts`. */
const READY = "waffleTests"
const HANG_MS = 60_000
const STORAGE_MS = 10_000

/** Milliseconds for one turn. */
export interface Sample {
  /** By the clock of the page. */
  readonly ms: number
  /** What the Workers of the browser used. */
  readonly cpu: number
}
export interface VisitorOptions {
  /** Use the browser of this one. */
  readonly beside?: Visitor
  /** For kernels that end Workers, whose CPU time is gone with them: `cpu` is then the time of the page too. */
  readonly onlyTime: boolean
}
type Page = Record<typeof READY, (method: string, args: unknown[], at?: number) => Promise<unknown>>

export class Visitor {
  private constructor(
    private readonly run: TestRun,
    readonly side: Side,
    private readonly page: TestPage,
    /** The first processes of the browser. */
    private readonly processes: readonly number[],
    private readonly options: VisitorOptions,
  ) {}

  static async open(run: TestRun, side: Side, options: VisitorOptions): Promise<Visitor> {
    const { beside } = options
    const others = new Set(childrenOf(process.pid))
    const manifest = await manifestFor(run, side)
    const page = await TestPage.open(run, side.site, {
      ready: READY,
      folder: side.folder,
      kernel: side.kernel,
      beside: beside?.page,
      respond: (path) => (path === `/programs/${MANIFEST}` ? new Response(manifest) : undefined),
    })
    const started = childrenOf(process.pid).filter((pid) => !others.has(pid))
    return new Visitor(run, side, page, beside?.processes ?? started, options)
  }
  /** Leaves the last page, and opens one that has nothing on its disk. */
  async visit(): Promise<void> {
    await this.page.reload()
    await this.page.evaluate(emptyStorage, STORAGE_MS)
  }
  /** What the page needed to load, and then its kernel to start. The time in which the runner looked at the page is not in it. */
  async firstPrompt(): Promise<Sample> {
    const ms = await this.page.evaluate(
      async ([ready, argv, prompt]: readonly [typeof READY, readonly string[], string]) => {
        const ask = (globalThis as unknown as Page)[ready]
        const [visit] = performance.getEntriesByType("navigation") as PerformanceNavigationTiming[]
        const started = performance.now()
        await ask("boot", [])
        const at = (await ask("open", [argv])) as number
        await ask("see", [prompt], at)
        const ms = performance.now() - started
        await ask("close", [], at)
        await ask("ended", [], at)
        return visit!.domContentLoadedEventStart + ms
      },
      [READY, DASH, PROMPT],
    )
    return { ms, cpu: ms }
  }
  /** Does what the rows need, and then short commands until the browser has compiled the usual ways well. */
  async warmUp(rows: readonly Row[]): Promise<void> {
    for (const { setup } of rows) if (setup) await this.script(setup)
    const turns = turnsOf(WARMING, this.side)
    for (let i = 0; i < WARMING.times; i++)
      await this.script(scriptOf(WARMING, turns), `${turns}\n`)
  }
  async measure(row: Row): Promise<Sample> {
    const turns = turnsOf(row, this.side)
    const before = workerTimes(this.processes)
    const ms = await this.script(scriptOf(row, turns), `${turns}\n`)
    const used = this.options.onlyTime ? ms : usedSince(before, workerTimes(this.processes))
    const sample = { ms: ms / turns, cpu: used / turns }
    if (row.after) await this.script(row.after)
    return sample
  }
  /** With everything else in the same browser. */
  close(): Promise<void> {
    return this.run.lifecycle.closeContext(this.page.context)
  }
  private async script(script: string, out = ""): Promise<number> {
    const run: Run = { argv: ["/usr/bin/dash", "-c", script], cwd: "/tmp", limitMs: HANG_MS }
    const { ran, ms } = await this.page.evaluate(
      async ([ready, asked]: readonly [typeof READY, Run]) => {
        const started = performance.now()
        const ran = (await (globalThis as unknown as Page)[ready]("run", [asked])) as Ran
        return { ran, ms: performance.now() - started }
      },
      [READY, run],
    )
    if (ran.status !== 0 || ran.err || ran.out !== out)
      throw new Error(`${this.side.name}: ${script}\n${JSON.stringify(ran)}`)
    return ms
  }
}
const turnsOf = ({ turns, turnsToday }: Pick<Row, "turns" | "turnsToday">, side: Side): number =>
  isToday(side) ? turnsToday : turns

/** In the page, before its kernel starts. The Workers of the last page may still hold their files for a moment. */
async function emptyStorage(limitMs: number): Promise<void> {
  const root = await navigator.storage.getDirectory()
  const end = performance.now() + limitMs
  for (;;) {
    const names = await Array.fromAsync(root.keys())
    if (names.length === 0) return
    const removals = names.map((name) => root.removeEntry(name, { recursive: true }))
    const failed = (await Promise.allSettled(removals)).find(({ status }) => status === "rejected")
    if (failed && performance.now() > end) throw (failed as PromiseRejectedResult).reason
  }
}
async function manifestFor({ plan }: TestRun, { kernel }: Side): Promise<string> {
  const lists = planned.lists(plan.folder, kernel, plan.suite)
  const all = (await Bun.file(`${lists}/${MANIFEST}`).json()) as { programs: ProgramRow[] }
  const programs = all.programs.filter(({ id }) => PROGRAMS.has(id))
  return JSON.stringify({ programs })
}
