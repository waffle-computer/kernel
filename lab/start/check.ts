/** Usage: bun check.ts ENGINE... */
import { mkdtemp, rm } from "node:fs/promises"
import { ENGINES, type Engine, PLAYWRIGHT } from "../home/browsers.ts"
import { collect, serve } from "./site.ts"

const LIMIT_MS = 120_000
const RELOADS = Number(process.env.LAB_RELOADS ?? 5)
/** A reload that takes longer than this says where its time went. */
const SLOW_MS = 400
const site = await serve(await collect(["start"]), false)
const playwright = await import(PLAYWRIGHT)
let bad = 0
interface Reloadable { goto(url: string, options?: object): Promise<unknown>; reload(options: object): Promise<unknown>; evaluate<T>(work: () => Promise<T>): Promise<T> }
/** Every script in every way to start. */
async function scripts(engine: Engine, page: Reloadable): Promise<void> {
  await page.goto(`http://127.0.0.1:${site.port}/t/start/?page=check&run=${engine}`, { waitUntil: "commit" })
  const { modes, error } = (await site.wait("result", engine, LIMIT_MS)) as { modes?: Record<string, { right: number; wrong: string[] }>; error?: string }
  if (error) throw new Error(error)
  for (const [mode, { right, wrong }] of Object.entries(modes!)) {
    bad += wrong.length
    console.log(engine, mode, right, "right", wrong.length, "wrong", wrong.join("\n"))
  }
}
/** Load a page again right after it wrote. The next one must find that, and should not wait for the old one. */
async function reloads(engine: Engine, page: Reloadable): Promise<void> {
  const run = `left-${engine}`
  const took: number[] = []
  await page.goto(`http://127.0.0.1:${site.port}/t/start/?page=left&run=${run}`, { waitUntil: "commit" })
  for (let turn = 0; turn <= RELOADS; turn++) {
    const { had, readyMs, error, steps } = (await site.wait("result", `${run}-${turn}`, LIMIT_MS)) as { had?: string; readyMs?: number; error?: string; steps?: string }
    const wanted = turn === 0 ? "" : `${turn - 1}\n${turn - 1}\n`
    if (error || had !== wanted) {
      bad++
      console.log(engine, "reload", turn, "LOST", JSON.stringify(had), error ?? "")
    }
    took.push(Math.round(readyMs ?? 0))
    if ((readyMs ?? 0) > SLOW_MS) console.log(engine, "slow", turn, new Date().toISOString(), steps)
    if (turn < RELOADS) await page.reload({ waitUntil: "commit" })
  }
  console.log(engine, "reloads ready after", took.join(" "), "ms")
}
/** Where a volume says who wrote last: the start of each file of the site. For a page of the site without a kernel. */
async function marks(): Promise<readonly string[]> {
  const found: string[] = []
  const look = async (folder: FileSystemDirectoryHandle): Promise<void> => {
    for await (const entry of folder.values()) {
      if (entry.kind === "directory") await look(entry as FileSystemDirectoryHandle)
      else found.push(`${entry.name} ${new Uint8Array(await (await (entry as FileSystemFileHandle).getFile()).slice(0, 2 * 4096).arrayBuffer()).toHex()}`)
    }
  }
  await look(await navigator.storage.getDirectory())
  return found.toSorted()
}
/** A page that only looks at a volume leaves no mark there, also not when it is left. Otherwise the programs of a page that comes back would end. */
async function looks(engine: Engine, page: Reloadable): Promise<void> {
  const origin = `http://127.0.0.1:${site.port}`
  const marked = async (): Promise<string> => {
    await page.goto(`${origin}/nothing`)
    return (await page.evaluate(marks)).join("\n")
  }
  const before = await marked()
  const turn = await page.evaluate(async () => Number(sessionStorage.getItem("turn")))
  await page.goto(`${origin}/t/start/?page=left&looks&run=looks-${engine}`, { waitUntil: "commit" })
  const { had, error } = (await site.wait("result", `looks-${engine}-${turn}`, LIMIT_MS)) as { had?: string; error?: string }
  const isRight = !error && had !== "" && before !== "" && (await marked()) === before
  if (!isRight) bad++
  console.log(engine, isRight ? "right" : "WRONG", "a page that only looked and was left has written nothing", JSON.stringify({ had, error }))
}
interface Browser { newPage(): Promise<Reloadable>; newCDPSession(page: Reloadable): Promise<{ send(method: string, options: object): Promise<unknown> }> }
/** The site's data is cleared while a tab has the volume open. A new tab begins with an empty one, and keeps it when the old tab is closed. */
async function oldTab(engine: Engine, context: Browser): Promise<void> {
  const origin = `http://127.0.0.1:${site.port}`
  const open = async (tab: Reloadable, run: string): Promise<{ error?: string; had?: string }> => {
    await tab.goto(`${origin}/t/start/?page=left&run=${run}`, { waitUntil: "commit" })
    return (await site.wait("result", `${run}-0`, LIMIT_MS)) as { error?: string; had?: string }
  }
  const page = await context.newPage()
  await open(page, `old-${engine}`)
  const session = await context.newCDPSession(page)
  await session.send("Storage.clearDataForOrigin", { origin, storageTypes: "all" })
  const tab = await context.newPage()
  const beside = await open(tab, `beside-${engine}`)
  await page.goto("about:blank")
  await tab.reload({ waitUntil: "commit" })
  const after = (await site.wait("result", `beside-${engine}-1`, LIMIT_MS)) as { error?: string; had?: string }
  const isRight = beside.had === "" && after.had === "0\n0\n"
  if (!isRight) bad++
  console.log(engine, isRight ? "right" : "WRONG", "a new tab after a clear has a volume of its own", JSON.stringify([beside, after]))
}
for (const engine of process.argv.slice(2) as Engine[]) {
  const profile = await mkdtemp(`${process.env.LAB_SCRATCH ?? "/work/tmp"}/sc-`)
  const context = await playwright[engine].launchPersistentContext(profile, { headless: true, executablePath: ENGINES[engine] })
  try {
    const page = context.pages()[0] ?? (await context.newPage())
    page.on("console", (message: { text(): string }) => console.log(engine, "console", message.text()))
    page.on("pageerror", (error: Error) => console.log(engine, "page error", error.message))
    if (!process.env.LAB_RELOADS_ONLY) await scripts(engine, page)
    await reloads(engine, page)
    await looks(engine, page)
    // This page has the volume, and a second one would wait for it.
    await page.goto("about:blank")
    if (engine === "chromium") await oldTab(engine, context)
  } catch (error) {
    bad++
    console.log(engine, "FAILED", String(error))
  }
  await Promise.race([context.close(), Bun.sleep(8000)])
  await rm(profile, { recursive: true, force: true, maxRetries: 5 })
}
site.stop()
process.exit(bad)
