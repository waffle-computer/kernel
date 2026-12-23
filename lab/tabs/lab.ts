/** Build the prototype and open tabs of it. */
import { cp, mkdtemp, rm } from "node:fs/promises"
import type { Page } from "playwright"
import { GUEST_NAMES } from "../combined/guest-names.ts"
import { GUESTS, PROGRAMS, SCRATCH, WAFFLIFY } from "../combined/places.ts"
import { CHECKED } from "../files/checked.ts"
import { buildBrowserBundle, resolveWafflePackageRoot } from "../home/scoreboard/lib/waffle-bundle.ts"
import { type Engine, ISOLATED, openTabs, type Tabs } from "./browser.ts"

const HERE = import.meta.dir
const COMBINED = `${HERE}/../combined`
const SOURCES = [`${HERE}/page.ts`, `${HERE}/disk-worker.ts`, `${COMBINED}/worker.ts`]
const PAGE = "<!doctype html><link rel=icon href=data:,><script type=module src=/page.js></script>"

export interface LabTab {
  readonly page: Page
  call<T>(op: string, ...args: unknown[]): Promise<T>
}
export interface TabsLab extends Tabs {
  /** With `opener`, a page of the lab, that page opens the tab, which may then close itself. */
  open(opener?: Page): Promise<LabTab>
}

export async function buildTabs(out: string): Promise<void> {
  const built = await Bun.build({ entrypoints: SOURCES, outdir: out, naming: "[name].[ext]", define: { "process.env.LAB_FIVE": '""', ...CHECKED }, target: "browser", format: "esm" })
  if (!built.success) throw new Error(built.logs.join("\n"))
}

/**
 * Programs for main, and `programs.json` with their paths and receipts: the released ones, and `files` as `guests/build.ts`
 * makes it. Main runs a prepared program only with the receipt for exactly these bytes.
 */
const MAIN_GUESTS = `${process.env.TABS_PACK ?? "/work/cache/waffle-redesign/tabs-pack"}/guests-main`
interface MainProgram { readonly id: string; readonly prepared: { readonly output: { readonly sha256: string } } }
async function mainPrograms(): Promise<unknown[]> {
  const rows = (await Bun.file(`${MAIN_GUESTS}/programs.json`).json()) as MainProgram[]
  for (const { id, prepared } of rows) {
    const bytes = await Bun.file(`${MAIN_GUESTS}/${id}.wasm`).bytes()
    if (new Bun.CryptoHasher("sha256").update(bytes).digest("hex") !== prepared.output.sha256) throw new Error(`${id} is not the program of its receipt`)
  }
  return rows.map((row) => ({ ...row, url: `/programs/${row.id}.wasm` }))
}
/** Today's runtime from a checkout, with the same test programs. */
const MAIN_WORKERS = ["fs-worker", "opfs-io-worker", "preview1-worker", "notification-worker", "process-owner-worker"]
async function buildMain(out: string, checkout: string): Promise<void> {
  const root = resolveWafflePackageRoot(checkout)
  await Bun.write(`${out}/page.js`, await buildBrowserBundle(`${HERE}/main-page.ts`, root))
  for (const name of MAIN_WORKERS) {
    const body = await buildBrowserBundle(`${root}/browser/${name}.ts`, root)
    for (const path of [`${name}.js`, `${name}.ts`, `browser/${name}.ts`]) await Bun.write(`${out}/${path}`, body)
  }
  await cp(`${root}/interrupt/wafflify.wasm`, `${out}/wafflify.wasm`)
  await Bun.write(`${out}/programs.json`, JSON.stringify(await mainPrograms()))
}

/** With `main`, a checkout of the kernel, its runtime runs instead of the prototype. */
export async function openTabsLab(engine: Engine, main?: string): Promise<TabsLab> {
  const dist = await mkdtemp(`${SCRATCH}/wd-`)
  if (main) await buildMain(dist, main)
  else await buildTabs(dist)
  const guests = new Set(GUEST_NAMES.map((name) => `${name}.wasm`))
  const place = (path: string): string | undefined => {
    const program = /^\/programs\/([\w.-]+)$/.exec(path)?.[1]
    if (program) return `${main ? MAIN_GUESTS : PROGRAMS}/${program}`
    const name = path.slice(1)
    if (guests.has(name)) return `${GUESTS}/${name}`
    if (main) return `${dist}/${name.replace(/^main\//, "")}`
    if (name === "wafflify.wasm") return WAFFLIFY
    return /^(page|worker|disk-worker)\.js$/.test(name) ? `${dist}/${name}` : undefined
  }
  const tabs = await openTabs(engine, (_, path) => {
    if (path === "/") return new Response(PAGE, { headers: { ...ISOLATED, "content-type": "text/html" } })
    if (path === "/clear") return new Response("cleared", { headers: { ...ISOLATED, "Clear-Site-Data": '"storage"' } })
    const file = place(path)
    // Programs come from the browser's cache the second time, as from a real server.
    const cached = path.endsWith(".wasm") ? "max-age=3600" : "no-cache"
    return file ? new Response(Bun.file(file), { headers: { ...ISOLATED, "cache-control": cached } }) : new Response("", { status: 404 })
  })
  return {
    ...tabs,
    async open(opener) {
      const [page] = opener ? await Promise.all([tabs.context.waitForEvent("page"), opener.evaluate("void window.open('/')")]) : [await tabs.tab()]
      await page.waitForFunction("globalThis.tabs && globalThis.crossOriginIsolated")
      return {
        page,
        call: (op, ...args) => page.evaluate(([name, rest]: [string, unknown[]]) => (globalThis as unknown as { tabs(op: string, ...args: unknown[]): unknown }).tabs(name, ...rest), [op, args] as [string, unknown[]]) as Promise<never>,
      }
    },
    async close() {
      await tabs.close()
      await rm(dist, { recursive: true, force: true })
    },
  }
}
