/**
 * Whether the calls read and write the tables in the right order while others work on them, with real threads. It says how
 * many answers had to be right, too, because a test that hardly looks proves nothing. On ARM the order of accesses is
 * looser than on x86, so this has to run there. Usage: bun order.ts ENGINE|bun [MS for each scene]
 *
 * `LAB_CORE`: who answers, as everywhere. `ORDER_DIST`: a directory that `freeze.ts` made, for a machine without packages.
 */
import { mkdtemp, rm } from "node:fs/promises"
import { loadavg } from "node:os"
import { ENGINES, type Engine, PLAYWRIGHT, settingsOf } from "../../../home/browsers.ts"
import { SCRATCH } from "../../places.ts"
import { CORE_FILES } from "../../../../packages/waffle/tests/kernel/built-core.ts"
import { TYPESCRIPT } from "../../../../packages/waffle/kernel/core/load.ts"
import { buildInto } from "./build.ts"
import { NAMES, type Played, play } from "./play.ts"

const [engine = "bun", ms = "2000"] = process.argv.slice(2)
const HERE = import.meta.dir
const CORE = process.env.LAB_CORE ?? TYPESCRIPT
const ISOLATED = { "Cross-Origin-Opener-Policy": "same-origin", "Cross-Origin-Embedder-Policy": "require-corp" }
const PAGE = "<!doctype html><link rel=icon href=data:,><script type=module src=/page.js></script>"

let bad = 0
function show(version: string, { scene, changes, seen }: Played): void {
  const sum = (field: "looks" | "still" | "torn" | "stale"): number => seen.reduce((all, one) => all + one[field], 0)
  const wrong = sum("torn") + sum("stale")
  bad += wrong
  // Every scene has to look at both: whole states, and changes that are under way.
  const isTried = sum("still") > 1000 && sum("looks") - sum("still") > 1000
  if (!isTried) bad++
  const verdict = isTried ? "right" : "HARDLY TRIED"
  console.log(engine, version, CORE, wrong > 0 ? "WRONG" : verdict, scene, `${changes} changes, ${sum("looks")} looks, ${sum("still")} at a known state, ${sum("torn")} torn, ${sum("stale")} not what was there`, seen.flatMap((one) => one.bad).slice(0, 3).join("; "))
}

async function inBrowser(): Promise<void> {
  const scratch = await mkdtemp(`${SCRATCH}/order-`)
  const dist = process.env.ORDER_DIST ?? scratch
  if (dist === scratch) await buildInto(scratch)
  const paths = new Map([["/page.js", `${dist}/page.js`], ["/worker.js", `${dist}/worker.js`]].concat(CORE_FILES.map((path) => [`/core/${path}`, `${dist}/core/${path}`])) as [string, string][])
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(request) {
      const { pathname } = new URL(request.url)
      if (pathname === "/") return new Response(PAGE, { headers: { ...ISOLATED, "content-type": "text/html" } })
      const path = paths.get(pathname)
      return path ? new Response(Bun.file(path), { headers: ISOLATED }) : new Response("", { status: 404 })
    },
  })
  const playwright = await import(PLAYWRIGHT)
  const browser = await playwright[engine].launch({ headless: true, executablePath: ENGINES[engine as Engine], ...settingsOf(engine) })
  try {
    const page = await browser.newPage()
    page.on("pageerror", (error: Error) => console.log(engine, "WRONG page error", error.message))
    await page.goto(server.url.href)
    await page.waitForFunction("globalThis.play")
    for (const scene of NAMES) show(browser.version(), (await page.evaluate(`play(${JSON.stringify(scene)}, ${Number(ms)}, ${JSON.stringify(CORE)})`)) as Played)
  } finally {
    await browser.close()
    server.stop(true)
    await rm(scratch, { recursive: true, force: true })
  }
}
async function inBun(): Promise<void> {
  for (const scene of NAMES) show(Bun.version, await play(scene, Number(ms), CORE, () => new Worker(`${HERE}/worker.ts`)))
}
await (engine === "bun" ? inBun() : inBrowser())
console.log("load", loadavg().map((n) => n.toFixed(1)).join(" "))
process.exit(Math.min(bad, 1))
