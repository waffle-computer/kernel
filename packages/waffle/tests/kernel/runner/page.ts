/** One browser with a page of a kernel in it, and the server that the page comes from. */
import { existsSync } from "node:fs"
import { join } from "node:path"
import type { BrowserContext, Page } from "playwright"
import type { BrowserSettings } from "../../../testing/browser-runner-lifecycle.ts"
import { processesOf } from "./folder.ts"
import { Engine, isPlaywright, type PlaywrightEngine } from "./names.ts"
import { programFile } from "./places.ts"
import { type Plan, planned } from "./plan.ts"
import type { Site } from "./sites.ts"
import type { TestRun } from "./test-run.ts"

const ISOLATED = {
  "Cross-Origin-Opener-Policy": "same-origin",
  "Cross-Origin-Embedder-Policy": "require-corp",
}
const PAGE = "<!doctype html><link rel=icon href=data:,><script type=module src=/page.js></script>"
const JAVASCRIPT = "text/javascript"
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

/** Playwright's Firefox records where every promise was made, which Mozilla's doesn't. */
const LIKE_MOZILLAS = { "javascript.options.asyncstack": false }
/** Unlike Playwright's small Chromium for Linux, the whole one turns a bad memory access into a trap. */
const WHOLE_CHROMIUM: BrowserSettings = { channel: "chromium" }

export interface PageOptions {
  /** Answers for some paths instead of the files, for tests of what comes late, wrong or not at all. */
  readonly respond?: (path: string) => Response | Promise<Response | undefined> | undefined
  /** The global that the page sets when it is ready. */
  readonly ready: string
  /** For programs that do what they must not. */
  readonly isWhole?: boolean
  readonly firefoxUserPrefs?: BrowserSettings["firefoxUserPrefs"]
}

const MESA = "/usr/share/glvnd/egl_vendor.d/50_mesa.json"
/** WebKit crashes in NVIDIA's driver when several of its browsers are open. These pages draw nothing. */
const DRAWN_BY_MESA = { __EGL_VENDOR_LIBRARY_FILENAMES: MESA, LIBGL_ALWAYS_SOFTWARE: "1" }

export class TestPage {
  context!: BrowserContext
  page!: Page
  private constructor(
    private readonly run: TestRun,
    private readonly engine: PlaywrightEngine,
    /** With a slash at its end. */
    readonly url: string,
    readonly profile: string,
    private readonly options: PageOptions,
  ) {}

  static async open(run: TestRun, site: Site, options: PageOptions): Promise<TestPage> {
    const { engine, folder } = run.plan
    if (!isPlaywright(engine)) throw new Error(`${engine} has no page`)
    const { url } = serve(planned.site(folder, site), run.plan, options.respond)
    const profile = join(run.lifecycle.scratch, "profile")
    const opened = new TestPage(run, engine, url.href, profile, options)
    await opened.launch()
    run.version = opened.context.browser()?.version() ?? ""
    return opened
  }
  private settings(): BrowserSettings {
    const { isWhole, firefoxUserPrefs } = this.options
    if (this.engine === Engine.Firefox)
      return { firefoxUserPrefs: { ...LIKE_MOZILLAS, ...firefoxUserPrefs } }
    return this.engine === Engine.Chromium && isWhole ? WHOLE_CHROMIUM : {}
  }
  private async launch(): Promise<void> {
    // OPFS needs a profile on disk in WebKit.
    this.context = await this.run.lifecycle.persistent(
      this.engine,
      this.profile,
      undefined,
      this.engine === Engine.WebKit && existsSync(MESA) ? DRAWN_BY_MESA : undefined,
      this.settings(),
    )
    this.context.on("page", (page) => this.listen(page))
    this.page = await this.context.newPage()
    await this.reload()
  }
  private listen(page: Page): void {
    page.on("pageerror", ({ message }) => this.run.log(`page error: ${message}`))
    page.on("console", (message) => this.run.log(`console: ${message.text()}`))
  }
  /** A fresh page. */
  async reload(): Promise<void> {
    await this.page.goto(this.url, { timeout: OPEN_MS })
    await this.whenReady(this.page)
  }
  async whenReady(page: Page): Promise<void> {
    const isReady = `globalThis.${this.options.ready} && globalThis.crossOriginIsolated`
    await page.waitForFunction(isReady, undefined, { timeout: OPEN_MS })
  }
  evaluate = <T>(work: (argument: never) => T | Promise<T>, argument: unknown): Promise<T> =>
    this.page.evaluate(work as (argument: unknown) => T, argument)

  /** Kills every process of this browser at once, and starts it again on the same profile. */
  async crash(): Promise<number> {
    const processes = await processesOf(this.profile)
    if (processes.length === 0) throw new Error("found no browser process to kill")
    for (const pid of processes) kill(pid)
    await Promise.race([
      this.run.lifecycle.closeContext(this.context).catch(() => undefined),
      Bun.sleep(CLOSE_MS),
    ])
    await this.launch()
    return processes.length
  }
}
/** Answers false for one that has ended by itself. */
export function kill(pid: number): boolean {
  try {
    return process.kill(pid, "SIGKILL")
  } catch {
    return false
  }
}

function serve(site: string, plan: Plan, respond: PageOptions["respond"]): Bun.Server<undefined> {
  return Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    idleTimeout: IDLE_SECONDS,
    async fetch(request) {
      const { pathname } = new URL(request.url)
      const instead = await respond?.(pathname)
      if (instead) return isolated(instead.body, WASM, { status: instead.status })
      if (pathname === "/") return isolated(PAGE, "text/html")
      if (pathname === `/${CLEAR}`)
        return isolated("", "text/html", { headers: { "Clear-Site-Data": '"storage"' } })
      const file = await findFile(site, pathname, plan)
      if (!file) return isolated("", "text/plain", { status: NOT_FOUND })
      return isolated(file, TYPES[pathname.slice(pathname.lastIndexOf(".") + 1)] ?? "")
    },
  })
}
const isolated = (
  body: BodyInit | null,
  type: string,
  { status, headers }: ResponseInit = {},
): Response =>
  new Response(body, { status, headers: { ...ISOLATED, ...headers, "content-type": type } })

async function findFile(site: string, path: string, plan: Plan) {
  const program = /^\/programs\/([\w.-]+)$/.exec(path)?.[1]
  if (program) return existing(await programFile(plan, program))
  if (!/^(?:\/[\w-][\w.-]*)+$/.test(path)) return undefined
  // A few test programs are not among the installed ones, and the page asks for them here.
  return (await existing(join(site, path))) ?? existing(join(planned.programs(plan.folder), path))
}
async function existing(path: string) {
  const file = Bun.file(path)
  return (await file.exists()) ? file : undefined
}
