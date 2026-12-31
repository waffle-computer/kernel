/** The pages that suites open, and how each is built. A run builds each one once, before its first browser starts. */
import { cp } from "node:fs/promises"
import { basename, dirname, join } from "node:path"
import { type BunPlugin, Glob } from "bun"
import { ADAPTERS } from "../adapters/folder.ts"
import { Kernel } from "./names.ts"
import { copyCore } from "../core/files.ts"
import { LANES_FILE } from "../../../kernel/core/source.ts"
import { FOLDER_FOR_PAGES } from "../core/builds.ts"
import { LAB, PACKAGE } from "./places.ts"
import { buildTodaySite } from "./today.ts"

const HOSTS = join(import.meta.dir, "../hosts")
export const Site = {
  /** Cases for programs, on today's kernel. */
  Today: "today",
  /** The same on the new one, and everything else that a test can ask of its page. */
  New: "new",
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
const ENTRIES: Readonly<Record<Exclude<Site, typeof Site.Today>, () => Entries>> = {
  [Site.New]: () => newEntries({}),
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
    // One that a test can stop in the middle of a change.
    "stuck-worker.js": join(HOSTS, "../../page/page-life/stuck-worker.ts"),
    // One that has a graphics card in every browser.
    "card-worker.js": join(HOSTS, "../page/api/windows/display-worker.ts"),
  }),
  [Site.Preview]: () => ({ ...SHIPPED, "page.js": join(HOSTS, "../preview/page.ts") }),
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
/** Beside the page, with all builds. */
export const MODULES = "core"
/** `hosts/core-place.ts` has it. */
export const CORE_PLACE = `/${MODULES}/${FOLDER_FOR_PAGES}`
export const WITH_RUST = { CORE_PLACE: JSON.stringify(CORE_PLACE) }
export interface SiteOptions {
  readonly isChecked?: boolean
  /** A folder that `scripts/build-kernel.ts` has made. The kernel of the page then has the core in Rust. */
  readonly modules?: string | undefined
}
export async function buildSite(
  site: Site,
  out: string,
  { isChecked = false, modules }: SiteOptions = {},
): Promise<void> {
  if (site === Site.Today) return buildTodaySite(out)
  // The core page chooses between builds itself, without a system.
  const getsRust = modules !== undefined && site !== Site.Core
  const define = { ...(isChecked && CHECKED), ...(getsRust && WITH_RUST) }
  await buildScripts(site, out, { define, plugins: getsRust ? COMMON.concat(coreOfSite) : COMMON })
  await cp(join(PACKAGE, "interrupt/wafflify.wasm"), join(out, "wafflify.wasm"))
  if (site === Site.Core) return copyCore(join(out, MODULES), modules)
  if (!getsRust) return
  await copyCore(join(out, MODULES), modules)
  await mustAskForRust(out)
}
/** The page and its Workers, without the Wasm modules beside them. */
export async function buildScripts(
  site: Exclude<Site, typeof Site.Today>,
  out: string,
  { define = {}, plugins = COMMON }: Partial<Pick<Bundling, "define" | "plugins">> = {},
): Promise<void> {
  const laterIn = (name: string): readonly string[] | undefined =>
    name === "page.js" ? LATER[site] : undefined
  await Promise.all(
    Object.entries(ENTRIES[site]()).map(([name, source]) =>
      bundle(source, join(out, name), { define, plugins, later: laterIn(name) }),
    ),
  )
}
/** A page that knows nothing of the core in Rust would have the other one, and nobody would notice. */
export async function mustAskForRust(out: string): Promise<void> {
  // Any of them, because the page may be split. Only what loads that core has the name of this file.
  for await (const file of new Glob("*.js").scan(out))
    if ((await Bun.file(join(out, file)).text()).includes(LANES_FILE)) return
  throw new Error(`${out}: this page can't have the core in Rust`)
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
const COMMON: readonly BunPlugin[] = [receipts, testsInPage, filesAtRoot]
/** What asks for the core in Rust, in the place of what asks for none. `system` is the file for whoever starts it as in a product. */
export const coreInRust = (system: string): BunPlugin => ({
  name: "the core in Rust",
  setup(build) {
    const started = { path: join(HOSTS, system) }
    build.onResolve({ filter: /^\.\.\/system\.ts$/ }, ({ importer }) =>
      importer === MACHINE ? started : undefined,
    )
    const page = { path: join(HOSTS, "page-core-in-rust.ts") }
    build.onResolve({ filter: /\/page-core\.ts$/ }, () => page)
    const worker = { path: join(HOSTS, "core-from-in-rust.ts") }
    build.onResolve({ filter: /\/core-from\.ts$/ }, () => worker)
  },
})
export const coreOfSite = coreInRust("system.ts")
interface Bundling {
  readonly define: Readonly<Record<string, string>>
  readonly plugins: readonly BunPlugin[]
  /** With it there are more files than `to`, beside that. Those named here keep their names. */
  readonly later: readonly string[] | undefined
}
async function bundle(
  source: string,
  to: string,
  { define, plugins, later }: Bundling,
): Promise<void> {
  const built = await Bun.build({
    entrypoints: [source].concat(later ?? []),
    splitting: later !== undefined,
    naming: { entry: "[name].js" },
    target: "browser",
    format: "esm",
    plugins: Array.from(plugins),
    define,
  })
  if (!built.success) throw new AggregateError(built.logs, `cannot build ${source}`)
  const first = `${basename(source, ".ts")}.js`
  for (const output of built.outputs) {
    const name = basename(output.path)
    await Bun.write(name === first ? to : join(dirname(to), name), output)
  }
}
