/** Serve pages with cross-origin isolation, open tabs of one profile on disk, and stop the processes behind them. */
import { mkdtemp, readdir, readFile, readlink, rm } from "node:fs/promises"
import type { BrowserContext, Page } from "playwright"
import { ENGINES, type Engine, PLAYWRIGHT } from "../home/browsers.ts"
import { SCRATCH } from "../combined/places.ts"
import { noteMisuse } from "../files/checked.ts"

export type { Engine }
export const ISOLATED = { "Cross-Origin-Opener-Policy": "same-origin", "Cross-Origin-Embedder-Policy": "require-corp" }

export interface Tabs {
  readonly engine: Engine
  readonly version: string
  readonly origin: string
  readonly context: BrowserContext
  /** Where the browser keeps its files. */
  readonly profile: string
  tab(path?: string): Promise<Page>
  /** Processes of this browser whose executable or command line matches. */
  processes(name: RegExp): Promise<number[]>
  close(): Promise<void>
}
export type Answer = (request: Request, path: string) => Response | Promise<Response>

/** Firefox runs all isolated tabs of one site in one process, so one of them can't be killed alone unless it is told otherwise. */
const OWN_PROCESSES = process.env.TABS_OWN_PROCESSES ? { "dom.ipc.processCount.webCOOP+COEP": 4 } : {}

export async function openTabs(engine: Engine, answer: Answer): Promise<Tabs> {
  const scratch = await mkdtemp(`${SCRATCH}/wt-`)
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", idleTimeout: 60, fetch: (request) => answer(request, new URL(request.url).pathname) })
  const playwright = await import(PLAYWRIGHT)
  // OPFS needs a profile on disk in WebKit, and Chromium behaves differently without one after a clear.
  // Playwright's Firefox records a stack for every async step unless it is told not to. And with a process kept ready for the
  // next tab, nobody can tell which process a tab got.
  const firefoxUserPrefs = engine === "firefox" ? { "javascript.options.asyncstack": false, "dom.ipc.processPrelaunch.enabled": false, ...OWN_PROCESSES } : undefined
  const context: BrowserContext = await playwright[engine].launchPersistentContext(`${scratch}/profile`, { headless: true, executablePath: process.env.TABS_BROWSER ?? ENGINES[engine], firefoxUserPrefs })
  const origin = server.url.href
  return {
    engine,
    version: context.browser()?.version() ?? "",
    origin,
    context,
    profile: `${scratch}/profile`,
    async tab(path = "") {
      const page = await context.newPage()
      page.on("pageerror", (error: Error) => {
        noteMisuse(error.message)
        console.error(engine, "page error", error.message)
      })
      page.on("console", (message) => console.error(engine, "console", message.text()))
      await page.goto(origin + path)
      return page
    },
    processes: (name) => descendants(name),
    async close() {
      await Promise.race([context.close().catch(() => undefined), Bun.sleep(5000)])
      server.stop(true)
      await rm(scratch, { recursive: true, force: true, maxRetries: 3 })
    },
  }
}

/** Processes that this script started, directly or not, by the name of their executable or a flag. */
async function descendants(name: RegExp): Promise<number[]> {
  const parents = new Map<number, number>()
  for (const entry of await readdir("/proc")) {
    if (!/^\d+$/.test(entry)) continue
    const stat = await readFile(`/proc/${entry}/stat`, "utf8").catch(() => "")
    if (stat) parents.set(Number(entry), Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]))
  }
  const mine = new Set([process.pid])
  for (let grew = true; grew; ) {
    const children = Array.from(parents).filter(([pid, parent]) => mine.has(parent) && !mine.has(pid))
    for (const [pid] of children) mine.add(pid)
    grew = children.length > 0
  }
  mine.delete(process.pid)
  const named = await Promise.all(Array.from(mine, async (pid) => {
    const [exe, line] = await Promise.all([readlink(`/proc/${pid}/exe`).catch(() => ""), readFile(`/proc/${pid}/cmdline`, "utf8").catch(() => "")])
    return name.test(`${exe} ${line.replaceAll("\0", " ")}`) ? pid : 0
  }))
  return named.filter((pid) => pid !== 0)
}
/** The processes that run pages. */
export const PAGE_PROCESS: Readonly<Record<Engine, RegExp>> = {
  chromium: /--type=renderer/,
  firefox: /-contentproc.* tab$|-contentproc.*\btab\b/,
  webkit: /WebProcess/,
}
export const NETWORK_PROCESS = /NetworkProcess/
