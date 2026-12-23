/**
 * bun kill-browser.ts ENGINE [ROUNDS] [OUT]: kills every process of the browser while a program writes and syncs,
 * starts it again on the same profile and checks the volume: whole, and not older than the last sync.
 */
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises"
import { join } from "node:path"
import type { BrowserContext } from "playwright"
import { callLab, closeClean, type Engine, launch, openLab, serve } from "./lab-browser.ts"

const [engine, rounds = "6", out = "out"] = Bun.argv.slice(2) as [Engine, string?, string?]
const profile = await mkdtemp(`${process.env.TMPDIR ?? "/work/tmp"}/rf-`)
const server = await serve("crash")

/** This run's browser, and only that: the processes started with its own profile directory, and their children. */
async function browserProcesses(): Promise<number[]> {
  const parents = new Map<number, number>()
  const mine = new Set<number>()
  for (const name of await readdir("/proc")) {
    const pid = Number(name)
    if (!Number.isInteger(pid) || pid === process.pid) continue
    const [line, stat] = await Promise.all([readFile(`/proc/${pid}/cmdline`, "utf8"), readFile(`/proc/${pid}/stat`, "utf8")]).catch(() => ["", ""])
    if (!stat) continue
    parents.set(pid, Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]))
    if (line.includes(profile)) mine.add(pid)
  }
  for (let grew = true; grew; ) {
    const children = Array.from(parents).filter(([pid, parent]) => mine.has(parent) && !mine.has(pid))
    for (const [pid] of children) mine.add(pid)
    grew = children.length > 0
  }
  return Array.from(mine)
}
const kill = (pid: number): void => {
  try {
    process.kill(pid, "SIGKILL")
  } catch {
    // It was gone already.
  }
}

const rows: unknown[] = []
let failed: string | undefined
try {
  for (let round = 0; round < Number(rounds); round++) {
    const context = await launch(engine, profile)
    const tab = await openLab(context, server.url.href, [])
    const from = await tab.evaluate(() => (globalThis as unknown as { begin(name: string): Promise<number> }).begin("killed"))
    await Bun.sleep(300 + Math.random() * 700)
    // What the page knew before the kill: a sync it reported must be there afterwards.
    const [synced, reached] = await tab.evaluate(() => (globalThis as unknown as { progress(): [number, number] }).progress())
    const pids = await browserProcesses()
    if (pids.length === 0) throw new Error("found no browser process to kill")
    pids.forEach(kill)
    await Promise.race([context.close().catch(() => undefined), Bun.sleep(5000)])
    const again = await launch(engine, profile)
    const after = await callLab<{ count: number; mountMs: number }>(await openLab(again, server.url.href, []), { part: "verify", name: "killed" })
    await again.close()
    rows.push({ round, from, synced, reached, after: after.count, mountMs: after.mountMs, killed: pids.length })
    if (after.count < synced) throw new Error(`round ${round}: ${after.count} is older than synced ${synced}`)
  }
} catch (error) {
  failed = String((error as Error).stack ?? error).slice(0, 1500)
} finally {
  ;(await browserProcesses()).forEach(kill)
  const again = (): Promise<BrowserContext> => launch(engine, profile)
  const { left } = await closeClean(await again(), server.url.href, again).catch((error: Error) => ({ left: [`unknown: ${error.message}`] }))
  if (left.length > 0) failed = `${failed ?? ""} left behind: ${left.join(" ")}`
  server.stop(true)
  await rm(profile, { recursive: true, force: true, maxRetries: 3 })
}
await Bun.write(join(out, `kill-browser-${engine}.json`), `${JSON.stringify({ engine, at: new Date().toISOString(), failed, rows }, null, 1)}\n`)
console.log(engine, failed ? `FAILED ${failed}` : "ok", JSON.stringify(rows))
process.exit(failed ? 1 : 0)
