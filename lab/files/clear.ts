/**
 * bun clear.ts ENGINE [OUT] [PART OF A NAME]: real tabs, one volume. The site's data is cleared while a tab has the volume open, a tab lets
 * go of it while another one writes or does not, and the browser is asked whether the file is still the site's. In WebKit
 * on Linux, its network process is also killed, which ends all open files.
 */
import { readdirSync, readFileSync, readlinkSync } from "node:fs"
import { mkdtemp, rm } from "node:fs/promises"
import { join } from "node:path"
import type { BrowserContext, Page } from "playwright"
import { closeClean, type Engine, launch, serve } from "./lab-browser.ts"

const [engine, out = "out", wanted = ""] = Bun.argv.slice(2) as [Engine, string?, string?]
const FILES = 20
const LIMIT_MS = 60_000
type Answer = Record<string, unknown>
interface Case { readonly name: string; run(tab: () => Promise<Page>): Promise<Answer>; isRight(found: Answer): boolean }
/** What was asked last, for the message when a case takes too long. */
let asked = ""
const call = (page: Page, name: string, ...args: unknown[]): Promise<Answer> => {
  asked = `${name} ${JSON.stringify(args)}`
  return page.evaluate(([name, args]) => ((globalThis as unknown as Record<string, (...args: unknown[]) => unknown>)[name as string]!)(...(args as unknown[])) as Promise<Answer>, [name, args] as const)
}

const errnosOf = (answer: unknown): number[] => (answer as { errnos: number[] }).errnos
const fileOf = (answer: unknown): string => (answer as { file: string }).file
const IO = -29

/** Clear under an open volume, perhaps let a new tab write, then sync in the old one. */
function clearCase(options: { neverAsks?: boolean; listens?: boolean }, waitMs: number, hasNewTab: boolean): Case {
  return {
    name: `clear, ${options.neverAsks ? "never asks" : "asks"}${options.listens ? ", listens" : ""}, sync after ${waitMs} ms${hasNewTab ? ", with a new tab" : ""}`,
    async run(tab) {
      const old = await tab()
      const mounted = await call(old, "mount", "v", options)
      const before = await call(old, "save", 1)
      const cleared = await call(old, "clear")
      const next = hasNewTab ? await tab() : undefined
      if (next) await call(next, "plainWrite", FILES)
      await Bun.sleep(waitMs)
      const after = await call(old, "save", 2, 20)
      await Bun.sleep(500)
      return { mounted, before, cleared, after, state: await call(old, "state"), newFiles: next && (await call(next, "plainRead", FILES)), names: await call(next ?? old, "names") }
    },
    isRight: ({ before, after, newFiles }) =>
      errnosOf(before)[0] === 0 && errnosOf(after).every((errno) => errno === (options.neverAsks ? 0 : IO)) && (!hasNewTab || (newFiles as unknown) === FILES),
  }
}
/** Clear under a volume that nobody uses, let a new tab write, then close the old one. */
function closeCase(listens: boolean): Case {
  return {
    name: `clear, the old tab ${listens ? "listens and " : ""}closes`,
    async run(tab) {
      const [old, other] = [await tab(), await tab()]
      await call(old, "mount", "v", { listens })
      await call(old, "save", 1)
      const cleared = await call(old, "clear")
      await Bun.sleep(300)
      await other.close()
      const soon = await call(old, "state")
      const next = await tab()
      await call(next, "mount", "v")
      await call(next, "save", 5)
      await call(next, "plainWrite", FILES)
      const state = await call(old, "state")
      await old.close()
      await Bun.sleep(1000)
      return { cleared, soon, state, newFiles: await call(next, "plainRead", FILES), names: await call(next, "names"), after: await call(next, "save", 6, 5) }
    },
    isRight: ({ state, newFiles, after }) => (newFiles as unknown) === FILES && errnosOf(after)[0] === 0 && (!listens || fileOf(state) === "CLEARED"),
  }
}
/** One tab lets go. Another one has the volume meanwhile. Then the first one comes back. */
function handOver(writes: boolean): Case {
  return {
    name: `let go, the other tab ${writes ? "writes" : "only reads"}`,
    async run(tab) {
      const [first, second] = [await tab(), await tab()]
      await call(first, "mount", "h")
      await call(first, "save", 1)
      const gone = await call(first, "letGo")
      await call(second, "mount", "h")
      const seen = await call(second, "read")
      if (writes) await call(second, "save", 2)
      await call(second, "stop")
      const back = await call(first, "takeBack")
      return { gone, seen, back, after: await call(first, "save", 3), read: await call(first, "read") }
    },
    isRight: ({ gone, seen, back, after }) =>
      fileOf(gone) === "CLOSED" && (seen as Answer).read === 1 && fileOf(back) === (writes ? "CHANGED" : "OPEN") && errnosOf(after)[0] === (writes ? IO : 0),
  }
}
/** Every process that this one started, and those they started. */
function descendants(): number[] {
  const parents = new Map<number, number>()
  for (const name of readdirSync("/proc")) {
    if (!/^\d+$/.test(name)) continue
    try {
      parents.set(Number(name), Number(/^PPid:\t(\d+)$/m.exec(readFileSync(`/proc/${name}/status`, "utf8"))![1]))
    } catch {}
  }
  const found = new Set([process.pid])
  for (let before = 0; before !== found.size; ) {
    before = found.size
    for (const [pid, parent] of parents) if (found.has(parent)) found.add(pid)
  }
  found.delete(process.pid)
  return Array.from(found)
}
function killNetworkProcess(): number {
  const isIt = (pid: number): boolean => {
    try {
      return /NetworkProcess$/.test(readlinkSync(`/proc/${pid}/exe`))
    } catch {
      return false
    }
  }
  const pids = descendants().filter(isIt)
  for (const pid of pids) process.kill(pid, "SIGKILL")
  return pids.length
}
/** WebKit ends every open file when its network process does, although nothing was deleted. */
function restartCase(isBusy: boolean): Case {
  return {
    name: `the network process is killed while the volume is ${isBusy ? "busy" : "idle"}`,
    async run(tab) {
      const page = await tab()
      await call(page, "mount", "r", { listens: true })
      await call(page, "save", 1)
      const work = isBusy ? call(page, "save", 2, 2000) : undefined
      await Bun.sleep(100)
      const killed = killNetworkProcess()
      const during = await work
      const after = await call(page, "save", 3, 20)
      const state = await call(page, "state")
      await call(page, "stop")
      const next = await tab()
      await call(next, "mount", "r")
      return { killed, during, after, state, read: await call(next, "read") }
    },
    isRight: ({ killed, during, after, read }) =>
      (killed as unknown) === 1 && [during ?? after, after].every((saves) => errnosOf(saves).every((errno) => errno === 0)) && (read as Answer).read === 3,
  }
}
const syncCost = (neverAsks: boolean, round: number): Case => ({
  name: `sync cost, ${neverAsks ? "never asks" : "asks"}, ${round}`,
  async run(tab) {
    const page = await tab()
    await call(page, "mount", "c", { neverAsks, listens: !neverAsks })
    await call(page, "save", 1, 50)
    const saves = await call(page, "save", 2, 300)
    await call(page, "stop")
    return saves
  },
  isRight: (saves) => errnosOf(saves).every((errno) => errno === 0),
})
/** Without the sign, Firefox does not finish a clear while the disk Worker sleeps, and in WebKit a new tab waits for its lock. */
const WITHOUT_SIGN: Record<Engine, Case[]> = {
  chromium: [clearCase({ neverAsks: true }, 1100, false), clearCase({}, 1100, false), closeCase(false)],
  webkit: [clearCase({ neverAsks: true }, 1100, false), clearCase({}, 1100, false)],
  firefox: [],
}
const CASES: Case[] = WITHOUT_SIGN[engine]
  .concat([clearCase({ listens: true }, 50, false), clearCase({ listens: true }, 50, true), closeCase(true), handOver(false), handOver(true)])
  .concat(engine === "webkit" && process.platform === "linux" ? [restartCase(false), restartCase(true)] : [])
  .concat([1, 2, 3].flatMap((round) => [syncCost(true, round), syncCost(false, round)]))

/** What a tab can still say after its case went wrong. */
const lastWords = (page: Page): Promise<unknown> =>
  Promise.race([Promise.all([call(page, "state"), call(page, "locks")]).catch((error: Error) => error.message), Bun.sleep(2000).then(() => "no answer")])

async function runCase({ name, run, isRight }: Case): Promise<object> {
  const profile = await mkdtemp(`${process.env.TMPDIR ?? "/work/tmp"}/rf-`)
  const server = await serve("clear")
  let context: BrowserContext | undefined
  try {
    context = await launch(engine, profile)
    let used = 0
    const tab = async (): Promise<Page> => openLabIn(context!, used++ === 0 ? context!.pages()[0] : undefined, server.url.href)
    const found = await Promise.race([run(tab), Bun.sleep(LIMIT_MS).then(() => Promise.reject(new Error(`timed out in ${asked}`)))])
    return { name, ok: isRight(found), ...found }
  } catch (error) {
    const tabs = await Promise.all((context?.pages() ?? []).map(lastWords))
    return { name, ok: false, error: String((error as Error).message ?? error).slice(0, 800), tabs }
  } finally {
    // After a clear, Chromium may refuse to list what is there. The profile goes away as a whole in any case.
    if (context) await closeClean(context, server.url.href, () => launch(engine, profile)).catch(() => undefined)
    server.stop(true)
    await rm(profile, { recursive: true, force: true, maxRetries: 3 })
  }
}
async function openLabIn(context: BrowserContext, page: Page | undefined, url: string): Promise<Page> {
  const tab = page ?? (await context.newPage())
  await tab.goto(url)
  await tab.waitForFunction("typeof lab === 'function'", undefined, { timeout: 20_000 })
  return tab
}

const rows: object[] = []
for (const one of CASES.filter(({ name }) => name.includes(wanted))) {
  const row = await runCase(one)
  rows.push(row)
  console.log(engine, JSON.stringify(row).slice(0, 1200))
}
await Bun.write(join(out, `clear-${engine}.json`), `${JSON.stringify({ engine, at: new Date().toISOString(), rows }, null, 1)}\n`)
process.exit(JSON.stringify(rows).includes('"ok":false') ? 1 : 0)
