/** One browser with a page of a kernel in it, and the server that the page comes from. */
import { existsSync } from "node:fs"
import { basename, join } from "node:path"
import type { BrowserContext, Page } from "playwright"
import { navigateTestPage } from "../../../testing/browser-navigation.ts"
import type { BrowserSettings } from "../../../testing/browser-runner-lifecycle.ts"
import { untilObserved, waitForPageCondition } from "../../../testing/page-wait.ts"
import { THREADS } from "../hosts/in-page.ts"
import { processesOf } from "./folder.ts"
import { Engine, isPlaywright, type Kernel, type PlaywrightEngine } from "./names.ts"
import { ANSWER, type PageAnswer, safariPlace, SafariSession } from "./safari.ts"
import { openPlainChromium } from "./plain-chromium.ts"
import { type Plan, planned } from "./plan.ts"
import { programFile } from "./programs.ts"
import type { Site } from "./sites.ts"
import { answerOf, type TestRun } from "./test-run.ts"
import { describeThreads, isCrashed } from "./threads.ts"

const ISOLATED = {
  "Cross-Origin-Opener-Policy": "same-origin",
  "Cross-Origin-Embedder-Policy": "require-corp",
}
const PAGE = "<!doctype html><link rel=icon href=data:,><script type=module src=/page.js></script>"
const JAVASCRIPT = "text/javascript"
const CONTENT_TYPE = "content-type"
const WASM = "application/wasm"
const TYPES: Readonly<Record<string, string>> = {
  js: JAVASCRIPT,
  ts: JAVASCRIPT,
  wasm: WASM,
  json: "application/json",
}
/** This path deletes everything that the site has stored. */
export const CLEAR = "clear"
/** An answer may be held back for longer than Bun's ten seconds. */
const IDLE_SECONDS = 120
const NOT_FOUND = 404
const OPEN_MS = 60_000
const CLOSE_MS = 5000
/** Said of a page that hangs. What its browser does then is in `TestRun.threads`. */
export const SILENT = "The page gives no answer."

/** Playwright's Firefox records where every promise was made, which Mozilla's doesn't. */
const LIKE_MOZILLAS = { "javascript.options.asyncstack": false }
/**
 * Playwright's small Chromium for Linux loses the whole page when a program reads or writes outside its memory. The whole
 * one, as other browsers, ends only the program.
 */
const WHOLE_CHROMIUM: BrowserSettings = { channel: "chromium" }

export interface PageOptions {
  /** Answers for some paths instead of the files, for tests of what comes late, wrong or not at all. */
  readonly respond?: (
    path: string,
    signal: AbortSignal,
  ) => Response | Promise<Response | undefined> | undefined
  /** The global that the page sets when it is ready. */
  readonly ready: string
  /** Where the page is in its site, which `respond` then has to answer. */
  readonly path?: string
  readonly firefoxUserPrefs?: BrowserSettings["firefoxUserPrefs"]
  /** Whose programs the page gets, when it is another than the kernel of the run. */
  readonly kernel?: Kernel
  /** Has a comparison build. Its profile is private to this browser. */
  readonly folder?: string
  /** Takes the browser and the tab of this one, so that only one of the two is open at a time. */
  readonly beside?: TestPage | undefined
  /** Its tabs are hidden and stopped as a person's are, see `openPlainChromium`. */
  readonly isPlain?: boolean
}

/** The processes that run pages. */
const PAGE_PROCESS: Readonly<Record<PlaywrightEngine, RegExp>> = {
  [Engine.Chromium]: /--type=renderer/,
  [Engine.Firefox]: /-contentproc.*\btab\b/,
  [Engine.WebKit]: /WebProcess/,
}
const NETWORK_PROCESS = /NetworkProcess/
const MESA = "/usr/share/glvnd/egl_vendor.d/50_mesa.json"
/** WebKit crashes in NVIDIA's driver when several of its browsers are open. These pages draw nothing. */
const DRAWN_BY_MESA = { __EGL_VENDOR_LIBRARY_FILENAMES: MESA, LIBGL_ALWAYS_SOFTWARE: "1" }

export class TestPage {
  context!: BrowserContext
  page!: Page
  private safari?: SafariSession
  private constructor(
    private readonly run: TestRun,
    private readonly engine: Engine,
    /** With a slash at its end. */
    readonly url: string,
    public profile: string,
    private readonly options: PageOptions,
  ) {}

  static async open(run: TestRun, site: Site, options: PageOptions): Promise<TestPage> {
    const { engine, folder, kernel } = run.plan
    const plan = { ...run.plan, kernel: options.kernel ?? kernel }
    const port = engine === Engine.Safari ? safariPlace().port : 0
    const opened: TestPage = new TestPage(
      run,
      engine,
      serve(planned.site(options.folder ?? folder, site), plan, port, (request) =>
        opened.respond(request),
      ),
      join(run.lifecycle.scratch, options.folder ? basename(options.folder) : "profile"),
      options,
    )
    await opened.launch()
    if (isPlaywright(engine) && !options.beside) run.browsers.push(opened)
    run.version = opened.context.browser()?.version() ?? ""
    return opened
  }
  private settings(): BrowserSettings {
    const { firefoxUserPrefs } = this.options
    if (this.engine === Engine.Firefox)
      return { firefoxUserPrefs: { ...LIKE_MOZILLAS, ...firefoxUserPrefs } }
    return this.engine === Engine.Chromium ? WHOLE_CHROMIUM : {}
  }
  /** What a page tells a test, and what the test answers instead of the files. */
  private async respond(request: Request): Promise<Response | undefined> {
    const { pathname } = new URL(request.url)
    if (pathname === THREADS) return new Response(await this.run.threads())
    if (pathname !== ANSWER) return this.options.respond?.(pathname, request.signal)
    this.safari?.answered((await request.json()) as PageAnswer)
    return new Response("")
  }
  private async openContext(): Promise<BrowserContext> {
    const { run, engine } = this
    if (engine === Engine.Safari) {
      this.safari = await SafariSession.open(safariPlace(), run.plan.folder)
      run.closers.push(() => this.safari!.close())
      return this.safari.asContext()
    }
    if (!isPlaywright(engine)) throw new Error(`${engine} has no page`)
    if (this.options.isPlain) {
      const { context, profile } = await openPlainChromium(run)
      this.profile = profile
      return context
    }
    // OPFS needs a profile on disk in WebKit.
    return run.lifecycle.persistent(
      engine,
      this.profile,
      undefined,
      this.engine === Engine.WebKit && existsSync(MESA) ? DRAWN_BY_MESA : undefined,
      this.settings(),
    )
  }
  private async launch(): Promise<void> {
    const { beside } = this.options
    if (beside) {
      this.context = beside.context
      this.page = beside.page
      return
    }
    this.context = await this.openContext()
    this.context.on("page", (page) => this.listen(page))
    this.page = await this.context.newPage()
    await this.reload()
  }
  /** One more tab of the same site, in the same browser. */
  async another(): Promise<TestPage> {
    const { run, engine, url, profile, options, context } = this
    const tab = new TestPage(run, engine, url, profile, options)
    tab.context = context
    tab.page = await context.newPage()
    await tab.reload()
    return tab
  }
  private listen(page: Page): void {
    page.on("pageerror", ({ message }) => this.run.log(`page error: ${message}`))
    page.on("console", (message) => this.run.log(`console: ${message.text()}`))
    page.on("crash", () => this.run.pageCrashed())
  }
  /** A fresh page. */
  async reload(): Promise<void> {
    const { href } = new URL(this.options.path ?? "", this.url)
    await navigateTestPage(this.page, href, { timeout: OPEN_MS })
    await this.whenReady(this.page)
  }
  async whenReady(page: Page): Promise<void> {
    const { ready } = this.options
    if (this.safari)
      return untilObserved(() => page.evaluate(isReady, ready), `the page's ${ready}`, OPEN_MS)
    await waitForPageCondition(page, isReady, ready, { timeout: OPEN_MS })
  }
  evaluate = <T>(work: (argument: never) => T | Promise<T>, argument: unknown): Promise<T> =>
    this.page.evaluate(work as (argument: unknown) => T, argument)

  /** For a case that hangs: what the page says of itself. */
  async describe(work: () => string | Promise<string>): Promise<string> {
    return (await answerOf(this.evaluate(work, undefined))) ?? SILENT
  }
  /** Whether they run without end, or wait for something. */
  async threads(): Promise<string> {
    const pages = await this.pageProcesses()
    const threads = await describeThreads(pages.concat(await this.networkProcesses()))
    return pages.length > 0 ? threads : `No process of a page is left.\n${threads}`
  }
  /** WebKit also ends the process of a page that was left so, when it doesn't end by itself. Then the open pages still answer. */
  async hasCrashed(): Promise<boolean> {
    const crashed = await Promise.all((await this.pageProcesses()).map((pid) => isCrashed(pid)))
    if (!crashed.includes(true)) return false
    const pages = this.context.pages()
    const answers = await Promise.all(pages.map((page) => answerOf(page.evaluate(() => true))))
    return answers.includes(undefined)
  }
  pageProcesses = async (): Promise<number[]> =>
    isPlaywright(this.engine) ? this.processes(PAGE_PROCESS[this.engine]) : []
  networkProcesses = (): Promise<number[]> => this.processes(NETWORK_PROCESS)
  private async processes(name: RegExp): Promise<number[]> {
    const pids = await processesOf(this.profile)
    const command = ["ps", "-ww", "-o", "pid=,args=", "-p", pids.join(",")]
    const lines = (await new Response(Bun.spawn(command).stdout).text()).split("\n")
    return lines.filter((line) => name.test(line)).map((line) => Number.parseInt(line, 10))
  }

  /** Kills every process of this browser at once, and starts it again on the same profile. */
  async crash(): Promise<number> {
    const processes = await processesOf(this.profile)
    if (processes.length === 0) throw new Error("found no browser process to kill")
    // Playwright has to notice first. If it sends a close to a browser that is just ending, the close fails, and then the
    // lifecycle starts no other browser.
    const noticed = this.context.waitForEvent("close", { timeout: CLOSE_MS })
    for (const pid of processes) kill(pid)
    await noticed.catch(() => undefined)
    await Promise.race([
      this.run.lifecycle.closeContext(this.context).catch(() => undefined),
      Bun.sleep(CLOSE_MS),
    ])
    await this.launch()
    return processes.length
  }
}
/** Runs in the page. */
const isReady = (name: string): boolean =>
  Boolean((globalThis as unknown as Record<string, unknown>)[name]) &&
  globalThis.crossOriginIsolated

/** Answers false for one that has ended by itself. */
export function kill(pid: number): boolean {
  try {
    return process.kill(pid, "SIGKILL")
  } catch {
    return false
  }
}

function serve(
  site: string,
  plan: Plan,
  port: number,
  respond: (request: Request) => Promise<Response | undefined>,
): string {
  const { url } = Bun.serve({
    port,
    hostname: "127.0.0.1",
    idleTimeout: IDLE_SECONDS,
    async fetch(request) {
      const { pathname } = new URL(request.url)
      const instead = await respond(request)
      if (instead) return isolated(instead.body, WASM, instead)
      if (pathname === "/") return isolated(PAGE, "text/html")
      if (pathname === `/${CLEAR}`)
        return isolated("", "text/html", { headers: { "Clear-Site-Data": '"storage"' } })
      const file = await findFile(site, pathname, plan)
      if (!file) return isolated("", "text/plain", { status: NOT_FOUND })
      return isolated(file, TYPES[pathname.slice(pathname.lastIndexOf(".") + 1)] ?? "")
    },
  })
  return url.href
}
const isolated = (
  body: BodyInit | null,
  type: string,
  { status, headers }: ResponseInit = {},
): Response => {
  const all = new Headers(headers)
  for (const [name, value] of Object.entries(ISOLATED)) all.set(name, value)
  if (!all.has(CONTENT_TYPE)) all.set(CONTENT_TYPE, type)
  return new Response(body, { status, headers: all })
}

async function findFile(site: string, path: string, plan: Plan) {
  const program = /^\/programs\/([\w.-]+)$/.exec(path)?.[1]
  if (program) return existing(await programFile(plan, program))
  if (!/^(?:\/[\w-][\w.-]*)+$/.test(path)) return undefined
  // A few test programs are not among the installed ones, and the page asks for them here.
  return (
    (await existing(join(site, path))) ??
    existing(join(planned.programs(plan.folder, plan.kernel), path))
  )
}
async function existing(path: string) {
  const file = Bun.file(path)
  return (await file.exists()) ? file : undefined
}
