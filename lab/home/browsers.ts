/** Build the lab, serve it with cross-origin isolation, and open it in one engine. */
import { mkdtemp, rm } from "node:fs/promises"
import { homedir, loadavg } from "node:os"

const HERE = import.meta.dir
const PROGRAMS = process.env.LAB_PROGRAMS ?? "/work/reports/waffle-speed/harness-scoreboard/.cache/programs/programs-v0.0.43"
export const PLAYWRIGHT = process.env.LAB_PLAYWRIGHT ?? "/work/projects/platform/node_modules/.bun/playwright-core@1.63.0/node_modules/playwright-core/index.mjs"
const CACHE = "/work/cache/ms-playwright"
const MAC_CACHE = `${homedir()}/Library/Caches/ms-playwright`
const LINUX = {
  chromium: `${CACHE}/chromium_headless_shell-1260/chrome-headless-shell-linux64/chrome-headless-shell`,
  firefox: `${CACHE}/firefox-1572/firefox/firefox`,
  webkit: `${CACHE}/webkit-2388/pw_run.sh`,
} as const
/** The version that the Mac has. */
export const OLDER_CHROMIUM = `${CACHE}/chromium_headless_shell-1255/chrome-headless-shell-linux64/chrome-headless-shell`
/** Unlike the headless shell for Linux, the whole browser turns a bad memory access into a trap. See `trap-page.ts`. */
export const WHOLE_CHROMIUM: LaunchOptions = { executablePath: `${CACHE}/chromium-1255/chrome-linux64/chrome`, args: ["--headless=new"] }
const MAC = {
  chromium: `${MAC_CACHE}/chromium_headless_shell-1255/chrome-headless-shell-mac-arm64/chrome-headless-shell`,
  firefox: `${MAC_CACHE}/firefox-1572/firefox/Nightly.app/Contents/MacOS/firefox`,
  webkit: `${MAC_CACHE}/webkit-2388/pw_run.sh`,
} as const
export const ENGINES = process.platform === "darwin" ? MAC : LINUX
export type Engine = keyof typeof ENGINES
/**
 * Playwright's Firefox is built for testing and records where every promise and async call was made. Mozilla's release does
 * not, and on main that alone more than doubled the time of file calls. So it is off here. `LAB_FIREFOX=playwright` keeps it.
 */
export const settingsOf = (engine: string): Pick<LaunchOptions, "firefoxUserPrefs"> =>
  engine === "firefox" && process.env.LAB_FIREFOX !== "playwright" ? { firefoxUserPrefs: { "javascript.options.asyncstack": false } } : {}
const ISOLATED = { "Cross-Origin-Opener-Policy": "same-origin", "Cross-Origin-Embedder-Policy": "require-corp" }

export interface Lab {
  readonly engine: Engine
  readonly version: string
  call<T>(op: string, ...args: unknown[]): Promise<T>
  /** A fresh page and Worker. */
  reload(): Promise<void>
  close(): Promise<void>
}

/** A job that waits in a queue runs a build made beforehand, whose directory `LAB_DIST` names. */
const FROZEN = process.env.LAB_DIST
/** The commit of the build that runs, which a queued job may have got after it was queued. */
export const commit = async (): Promise<string | undefined> => (FROZEN ? (await Bun.file(`${FROZEN}/commit.txt`).text()).trim() : undefined)
async function build(): Promise<string> {
  if (FROZEN) return FROZEN
  const out = await mkdtemp("/work/tmp/waffle-home-")
  await buildInto(out)
  return out
}
export async function buildInto(out: string): Promise<void> {
  const built = await Bun.build({ entrypoints: [`${HERE}/page.ts`, `${HERE}/worker.ts`], outdir: out, target: "browser", format: "esm" })
  if (!built.success) throw new Error(built.logs.join("\n"))
  await Bun.write(`${out}/wafflify.wasm`, Bun.file(`${HERE}/../../packages/waffle/dist/interrupt/wafflify.wasm`))
  await Bun.write(`${out}/guest.wasm`, Bun.file(process.env.GUEST ?? "/work/tmp/wh/guests/guest.wasm"))
}

export interface LaunchOptions {
  readonly args?: readonly string[]
  readonly executablePath?: string
  readonly firefoxUserPrefs?: Readonly<Record<string, boolean>>
}
export async function openLab(engine: Engine, options: LaunchOptions = {}): Promise<Lab> {
  const dist = await build()
  const files: Record<string, string> = { "/page.js": `${dist}/page.js`, "/worker.js": `${dist}/worker.js`, "/wafflify.wasm": `${dist}/wafflify.wasm`, "/guest.wasm": `${dist}/guest.wasm` }
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(request) {
      const { pathname } = new URL(request.url)
      if (pathname === "/") return new Response("<!doctype html><script type=module src=/page.js></script>", { headers: { ...ISOLATED, "content-type": "text/html" } })
      const program = /^\/programs\/([\w.-]+)$/.exec(pathname)?.[1]
      const path = program ? `${PROGRAMS}/${program}` : files[pathname]
      return path ? new Response(Bun.file(path), { headers: ISOLATED }) : new Response("", { status: 404 })
    },
  })
  const playwright = await import(PLAYWRIGHT)
  const browser = await playwright[engine].launch({ executablePath: ENGINES[engine], ...settingsOf(engine), ...options })
  const page = await browser.newPage()
  page.on("pageerror", (error: Error) => console.error("page error", error.message))
  page.on("console", (message: { text(): string }) => console.error("console", message.text()))
  const reload = async (): Promise<void> => {
    await page.goto(server.url.href)
    await page.waitForFunction("globalThis.lab && globalThis.crossOriginIsolated")
  }
  await reload()
  return {
    engine,
    version: browser.version(),
    call: (op, ...args) => page.evaluate(([name, rest]: [string, unknown[]]) => (globalThis as unknown as { lab(op: string, ...args: unknown[]): unknown }).lab(name, ...rest), [op, args]),
    reload,
    async close() {
      await browser.close()
      server.stop(true)
      if (!FROZEN) await rm(dist, { recursive: true, force: true })
    },
  }
}

export const load = (): string => loadavg()[0]!.toFixed(1)
export function median(values: readonly number[]): number {
  const sorted = values.toSorted((a, b) => a - b)
  return sorted[sorted.length >> 1]!
}
export function percentile(values: readonly number[], share: number): number {
  const sorted = values.toSorted((a, b) => a - b)
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * share))]!
}
