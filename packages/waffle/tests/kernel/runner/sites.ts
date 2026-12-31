/** The pages that suites open, and how each is built. A run builds each one once, before its first browser starts. */
import { cp } from "node:fs/promises"
import { basename, dirname, join } from "node:path"
import type { BunPlugin } from "bun"
import { ADAPTERS } from "../adapters/folder.ts"
import { Kernel } from "./names.ts"
import { copyCore } from "../core/files.ts"
import { CORE_FILE, LANES_FILE } from "../../../kernel/core/source.ts"
import { EXCHANGE_FILE } from "../../../kernel/shared-memory/exchange/contract.ts"
import { LAB, PACKAGE } from "./places.ts"
import { buildTodaySite } from "./today.ts"
import { TAB_DISK } from "../shared-memory/delivery/browser/shared.ts"

const HOSTS = join(import.meta.dir, "../hosts")
export const Site = {
  /** Cases for programs, on today's kernel. */
  Today: "today",
  /** The same on the new one, and everything else that a test can ask of its page. */
  New: "new",
  /** The same page with all builds of the core beside it, for a program that is stopped inside a call. */
  Checked: "checked",
  /** With files that come late. */
  Late: "late",
  /** With helpers that a test can silence. */
  Faults: "faults",
  /** Several of these share a workspace. */
  Tabs: "tabs",
  /** The kernel's core in both versions, without a system. */
  Core: "core",
  /** What an app gets: `createRuntime()`, and the Workers that the package ships instead of those for tests. */
  Package: "package",
  /** Each call of the page, with the same Workers. */
  Calls: "calls",
  /** It shows a page of a server inside, with the Workers that the package ships. */
  Preview: "preview",
  /** Buffers of mapped files, for both kinds of disk Workers that ship. */
  Delivery: "delivery",
} as const
export type Site = (typeof Site)[keyof typeof Site]

/** The page for cases that run on both kernels. */
export const siteOf = (kernel: Kernel): Site => (kernel === Kernel.New ? Site.New : Site.Today)

/** File names in the site, with their sources. */
type Entries = Readonly<Record<string, string>>
const TERMINALS = join(LAB, "terminals")
const ADAPTER_FILES: Entries = Object.fromEntries(
  ["nothing", "scripts"].map((name) => [
    `${ADAPTERS}/${name}.js`,
    join(HOSTS, `../adapters/${name}.ts`),
  ]),
)
const newEntries = (more: Entries): Entries => ({
  "page.js": join(HOSTS, "new-page.ts"),
  "worker.js": join(TERMINALS, "worker.ts"),
  "disk-worker.js": join(TERMINALS, "disk-worker.ts"),
  "admission-worker.js": join(LAB, "combined/admission-worker.ts"),
  "lane-worker.js": join(PACKAGE, "kernel/lane/worker.ts"),
  "runner.js": join(PACKAGE, "kernel/lane/runner.ts"),
  ...ADAPTER_FILES,
  ...more,
})
/** A part of the kernel's tests that has its own page and some Workers. */
const entriesIn = (folder: string, names: readonly string[]): Entries =>
  Object.fromEntries(names.map((name) => [`${name}.js`, join(LAB, folder, `${name}.ts`)]))
const SHIPPED: Entries = {
  "page.js": join(HOSTS, "package-page.ts"),
  "worker.js": join(PACKAGE, "kernel/worker/worker.ts"),
  "disk-worker.js": join(PACKAGE, "kernel/page/disk-worker.ts"),
  "admission-worker.js": join(PACKAGE, "kernel/worker/admission/worker.ts"),
  "lane-worker.js": join(PACKAGE, "kernel/lane/worker.ts"),
  "runner.js": join(PACKAGE, "kernel/lane/runner.ts"),
  // What a program brings along that runs JavaScript.
  "adapter.js": join(HOSTS, "../vite-app/adapter.ts"),
  // Only for a case that asks for it.
  "held-disk-worker.js": join(LAB, "faults/shipped-disk-worker.ts"),
}
const DELIVERY = join(HOSTS, "../shared-memory/delivery/browser")
const ENTRIES: Readonly<Record<Exclude<Site, typeof Site.Today>, () => Entries>> = {
  [Site.New]: () => newEntries({}),
  [Site.Checked]: () => newEntries({}),
  [Site.Late]: () => newEntries(entriesIn("late", ["page", "worker", "disk-worker"])),
  [Site.Faults]: () =>
    newEntries(
      entriesIn("faults", ["page", "worker", "disk-worker", "admission-worker", "lane-worker"]),
    ),
  [Site.Tabs]: () => newEntries(entriesIn("tabs", ["page", "disk-worker"])),
  [Site.Core]: () => ({
    "page.js": join(HOSTS, "core-page.ts"),
    "core-worker.js": join(HOSTS, "core-worker.ts"),
  }),
  [Site.Calls]: () => ({
    ...SHIPPED,
    ...ADAPTER_FILES,
    "page.js": join(HOSTS, "../page/api/browser.ts"),
    "display-worker.js": join(PACKAGE, "browser/display/worker-entry.ts"),
    // One that has a graphics card in every browser.
    "card-worker.js": join(HOSTS, "../page/api/windows/display-worker.ts"),
  }),
  [Site.Preview]: () => ({ ...SHIPPED, "page.js": join(HOSTS, "../preview/page.ts") }),
  [Site.Delivery]: () => ({
    ...SHIPPED,
    "page.js": join(DELIVERY, "page.ts"),
    "worker.js": join(DELIVERY, "worker.ts"),
    [TAB_DISK]: join(PACKAGE, "kernel/tabs/disk-worker.ts"),
  }),
  [Site.Package]: () => SHIPPED,
}

const MACHINE = join(PACKAGE, "kernel/page/own/machine.ts")
/** A page of these sites gets these in files of their own, as from a build that splits an app. */
const LATER: Partial<Record<Site, readonly string[]>> = {
  [Site.Calls]: [
    MACHINE,
    join(PACKAGE, "kernel/page/api/later/code.ts"),
    join(PACKAGE, "kernel/page/lanes.ts"),
  ],
}

/** `lock.ts` then looks whether the lock is used rightly. Builds for timings leave it out, as what ships does. */
const CHECKED = { LOCK_CHECKS: "true" }
/** Beside the page. With the module for mapped files, and with all builds of the core where a site has them. */
const MODULES = "core"
/** Such a site can't be built without `LAB_CORE_MODULES`. */
export const hasAllBuilds = (site: Site): boolean => site === Site.Core || site === Site.Checked
export async function buildSite(
  site: Site,
  out: string,
  { isChecked = false } = {},
): Promise<void> {
  if (site === Site.Today) return buildTodaySite(out)
  await buildScripts(site, out, { define: isChecked ? CHECKED : {} })
  await cp(join(PACKAGE, "interrupt/wafflify.wasm"), join(out, "wafflify.wasm"))
  if (hasAllBuilds(site)) await copyCore(join(out, MODULES))
  if (site === Site.Core) return
  for (const file of [CORE_FILE, LANES_FILE])
    await cp(join(PACKAGE, "kernel/core", file), join(out, file))
  // Workers look for it from their own file, which is at the root of a site.
  await cp(join(PACKAGE, "kernel/core", EXCHANGE_FILE), join(out, MODULES, EXCHANGE_FILE))
}
/** The page and its Workers, without the Wasm modules beside them. */
export async function buildScripts(
  site: Exclude<Site, typeof Site.Today>,
  out: string,
  { define = {} }: Partial<Pick<Bundling, "define">> = {},
): Promise<void> {
  const laterIn = (name: string): readonly string[] | undefined =>
    name === "page.js" ? LATER[site] : undefined
  await Promise.all(
    Object.entries(ENTRIES[site]()).map(([name, source]) =>
      bundle(source, join(out, name), { define, later: laterIn(name) }),
    ),
  )
}

const receipts: BunPlugin = {
  name: "prepared receipt",
  setup(build) {
    const path = join(PACKAGE, "interrupt/prepared.ts")
    build.onResolve({ filter: /^#prepared-receipt$/ }, () => ({ path }))
  },
}
/** Tests for `bun test` that a page runs too. */
const testsInPage: BunPlugin = {
  name: "bun:test in a page",
  setup(build) {
    const path = join(HOSTS, "../page/api/terminals/bun-test.ts")
    build.onResolve({ filter: /^bun:test$/ }, () => ({ path }))
  },
}
/** The runtime's files are at the root of the site, with the names in `Entries`. */
const filesAtRoot: BunPlugin = {
  name: "the runtime's files at the root",
  setup(build) {
    const path = join(HOSTS, "bundled.ts")
    build.onResolve({ filter: /^\.\/bundled\.ts$/ }, () => ({ path }))
  },
}
interface Bundling {
  readonly define: Readonly<Record<string, string>>
  /** With it there are more files than `to`, beside that. Those named here keep their names. */
  readonly later: readonly string[] | undefined
}
async function bundle(source: string, to: string, { define, later }: Bundling): Promise<void> {
  const built = await Bun.build({
    entrypoints: [source].concat(later ?? []),
    splitting: later !== undefined,
    naming: { entry: "[name].js" },
    target: "browser",
    format: "esm",
    plugins: [receipts, testsInPage, filesAtRoot],
    define,
  })
  if (!built.success) throw new AggregateError(built.logs, `cannot build ${source}`)
  const first = `${basename(source, ".ts")}.js`
  for (const output of built.outputs) {
    const name = basename(output.path)
    await Bun.write(name === first ? to : join(dirname(to), name), output)
  }
}
