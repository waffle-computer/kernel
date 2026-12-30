/**
 * The disk Workers that ship, with buffers of mapped files, in real browsers and on real storage.
 * `LAB_CORE_MODULES=FOLDER bun tests/kernel/shared-memory/delivery/browser/run.ts [ENGINE,…] [--measure ROUNDS]`
 * `FOLDER` is made by `scripts/build-kernel.ts`. The times are printed as JSON, a line for each browser and kind of disk Worker.
 */
import { join } from "node:path"
import type { BrowserContext } from "playwright"
import { navigateTestPage } from "../../../../../testing/browser-navigation.ts"
import { BrowserRunnerLifecycle, engines } from "../../../../../testing/browser-runner-lifecycle.ts"
import { CORE_MODULES } from "../../../places.ts"
import { PACKAGE } from "../../../runner/places.ts"
import { CORE_PLACE, coreOfSite, WITH_RUST } from "../../../runner/sites.ts"
import { Home, TAB_DISK, type TestApi } from "./shared.ts"

type Engine = keyof typeof engines
const LIMIT_MS = 300_000
const MEASURE = "--measure"

const receipts: Bun.BunPlugin = {
  name: "prepared receipt",
  setup(build) {
    const path = join(PACKAGE, "interrupt/prepared.ts")
    build.onResolve({ filter: /^#prepared-receipt$/ }, () => ({ path }))
  },
}
async function script(path: string): Promise<Blob> {
  const { outputs } = await Bun.build({
    entrypoints: [path],
    target: "browser",
    format: "esm",
    define: WITH_RUST,
    plugins: [coreOfSite, receipts],
  })
  return new Blob([await outputs[0]!.text()], { type: "application/javascript" })
}
async function site(): Promise<Record<string, Blob | string>> {
  if (!CORE_MODULES) throw new Error("LAB_CORE_MODULES has to name the folder with the built core")
  const wasm = await Bun.file(join(CORE_MODULES, "plain/kernel.wasm")).arrayBuffer()
  return {
    "/": "<!doctype html><title>Disk</title><script type=module src=/page.js></script>",
    "/page.js": await script(join(import.meta.dir, "page.ts")),
    "/worker.js": await script(join(import.meta.dir, "worker.ts")),
    "/disk-worker.js": await script(join(PACKAGE, "kernel/page/disk-worker.ts")),
    [TAB_DISK]: await script(join(PACKAGE, "kernel/tabs/disk-worker.ts")),
    [`${CORE_PLACE}/kernel.wasm`]: new Blob([wasm], { type: "application/wasm" }),
  }
}
interface Asked {
  readonly home: Home
  readonly rounds: number
}
/** Runs in the page. */
const ask = ({ home, rounds }: Asked): Promise<unknown> => {
  const { api } = globalThis as unknown as { api: TestApi }
  return rounds > 0 ? api.measure(home, rounds) : api.check(home)
}
/** Prints what the page answers. */
async function run(
  context: BrowserContext,
  engine: Engine,
  url: string,
  home: Home,
): Promise<void> {
  const page = await context.newPage()
  page.on("console", (message) => console.log(engine, message.text()))
  page.on("pageerror", (error) => console.error(engine, error))
  await navigateTestPage(page, url)
  const answer = await page.evaluate(ask, { home, rounds })
  console.log(JSON.stringify({ engine, home, answer }))
  await page.close()
}
async function runIn(engine: Engine, url: string): Promise<void> {
  // OPFS needs a profile on disk in WebKit.
  const context = await life.persistent(engine, join(life.scratch, engine))
  try {
    for (const home of Object.values(Home)) await run(context, engine, url, home)
  } finally {
    await life.closeContext(context)
  }
}

const [names = Object.keys(engines).join(), option, count] = process.argv.slice(2)
const rounds = option === MEASURE ? Number(count) : 0
const chosen = names.split(",") as Engine[]
if (option !== undefined && !(option === MEASURE && rounds > 0))
  throw new Error(`${MEASURE} needs a number of rounds`)
for (const name of chosen) if (!(name in engines)) throw new Error(`no browser ${name}`)

const life = new BrowserRunnerLifecycle(LIMIT_MS)
try {
  await life.init()
  const url = life.serve(await site())
  for (const engine of chosen) await runIn(engine, url)
} finally {
  await life.close()
}
