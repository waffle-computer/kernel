/**
 * How long the disk Workers that ship take to save and to read, in real browsers and on real storage. The suite `mapped-disk` is
 * about whether they are right.
 * `bun tests/kernel/shared-memory/delivery/browser/measure.ts ROUNDS [ENGINE,…]`
 * The times are printed as JSON, a line for each browser and kind of disk Worker.
 */
import { join } from "node:path"
import type { BrowserContext } from "playwright"
import { navigateTestPage } from "../../../../../testing/browser-navigation.ts"
import { BrowserRunnerLifecycle, engines } from "../../../../../testing/browser-runner-lifecycle.ts"
import { buildSite, Site } from "../../../runner/sites.ts"
import { Home, type TestApi, type Times } from "./shared.ts"

type Engine = keyof typeof engines
const LIMIT_MS = 300_000

async function site(): Promise<Record<string, Blob | string>> {
  const out = join(life.scratch, "site")
  await buildSite(Site.Delivery, out)
  const files = Array.from(new Bun.Glob("**/*").scanSync(out))
  return {
    "/": "<!doctype html><title>Disk</title><script type=module src=/page.js></script>",
    ...Object.fromEntries(files.map((file) => [`/${file}`, Bun.file(join(out, file))])),
  }
}
interface Asked {
  readonly home: Home
  readonly rounds: number
}
/** Runs in the page. */
const ask = ({ home, rounds }: Asked): Promise<Times> =>
  (globalThis as unknown as { api: TestApi }).api.measure(home, rounds)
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

const [count, names = Object.keys(engines).join()] = process.argv.slice(2)
const rounds = Number(count)
const chosen = names.split(",") as Engine[]
if (!(rounds > 0)) throw new Error("say how many rounds")
for (const name of chosen) if (!(name in engines)) throw new Error(`no browser ${name}`)

const life = new BrowserRunnerLifecycle(LIMIT_MS)
try {
  await life.init()
  const url = life.serve(await site())
  for (const engine of chosen) await runIn(engine, url)
} finally {
  await life.close()
}
