/** Build the prototype and open tabs of it. */
import { mkdtemp, rm } from "node:fs/promises"
import type { Page } from "playwright"
import { GUEST_NAMES } from "../combined/guest-names.ts"
import { GUESTS, PROGRAMS, SCRATCH, WAFFLIFY } from "../combined/places.ts"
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
  open(): Promise<LabTab>
}

export async function buildTabs(out: string): Promise<void> {
  const built = await Bun.build({ entrypoints: SOURCES, outdir: out, naming: "[name].[ext]", target: "browser", format: "esm" })
  if (!built.success) throw new Error(built.logs.join("\n"))
}

export async function openTabsLab(engine: Engine): Promise<TabsLab> {
  const dist = await mkdtemp(`${SCRATCH}/wd-`)
  await buildTabs(dist)
  const guests = new Set(GUEST_NAMES.map((name) => `${name}.wasm`))
  const place = (path: string): string | undefined => {
    const program = /^\/programs\/([\w.-]+)$/.exec(path)?.[1]
    if (program) return `${PROGRAMS}/${program}`
    const name = path.slice(1)
    if (guests.has(name)) return `${GUESTS}/${name}`
    if (name === "wafflify.wasm") return WAFFLIFY
    return /^(page|worker|disk-worker)\.js$/.test(name) ? `${dist}/${name}` : undefined
  }
  const tabs = await openTabs(engine, (_, path) => {
    if (path === "/") return new Response(PAGE, { headers: { ...ISOLATED, "content-type": "text/html" } })
    if (path === "/clear") return new Response("cleared", { headers: { ...ISOLATED, "Clear-Site-Data": '"storage"' } })
    const file = place(path)
    return file ? new Response(Bun.file(file), { headers: ISOLATED }) : new Response("", { status: 404 })
  })
  return {
    ...tabs,
    async open() {
      const page = await tabs.tab()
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
