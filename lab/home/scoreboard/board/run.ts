import { appendFileSync, mkdirSync } from "node:fs"
import { loadavg, release } from "node:os"
import { join, resolve } from "node:path"
import { parseArgs } from "node:util"
import type { RemoteTerminal } from "./page/remote.ts"
import { buildInputs, CASES, CaseId, type Expected } from "./lib/cases.ts"
import { buildExpected } from "./lib/expected.ts"
import { browserPss, PssPoller } from "./lib/memory.ts"
interface OsServer {
  readonly url: string
  resetServed(): void
  served(): { rawBytes: number; gzipBytes: number; requests: number }
}
import { planPages } from "./lib/plan.ts"
import { type BoardServer, buildRemoteScript, checkoutCommit, type PageMessage, startBoardServer } from "./lib/server.ts"
import { type BoardSession, type Engine, type OpenSession, type PlaywrightEngine, RemoteCall } from "./lib/browser.ts"
import { TARGETS, type TargetSpec } from "./lib/targets.ts"

export const Phase = { BOOT: "boot", TIMING: "timing", MEMORY: "memory" } as const
export type Phase = (typeof Phase)[keyof typeof Phase]
const BOOT_TIMEOUT_MS = 180_000
const TIMING_TIMEOUT_MS = 1_500_000

const { values } = parseArgs({
  options: {
    out: { type: "string" },
    checkout: { type: "string" },
    engines: { type: "string", default: "chromium,firefox,webkit" },
    targets: { type: "string", default: TARGETS.map((t) => t.id).join(",") },
    phases: { type: "string", default: "boot,timing,memory" },
    cases: { type: "string", default: CASES.map((c) => c.id).join(",") },
    samples: { type: "string", default: "5" },
    boots: { type: "string" },
    rounds: { type: "string", default: "1" },
    "max-forks": { type: "string" },
    label: { type: "string", default: "" },
    /** A built Waffle OS, for the waffle-os target. */
    "os-dist": { type: "string" },
    /** A directory written by export-site.ts, for machines without the harness's caches. */
    site: { type: "string" },
  },
})
if (!values.out) throw new Error("--out DIR is required")

const outDir = resolve(values.out)
mkdirSync(outDir, { recursive: true })
const engines = values.engines.split(",") as Engine[]
const phases = values.phases.split(",") as Phase[]
const cases = values.cases.split(",") as CaseId[]
const samples = Number(values.samples)
const targets = values.targets.split(",").map((id) => {
  const spec = TARGETS.find((t) => t.id === id)
  if (!spec) throw new Error(`unknown target ${id}`)
  return spec
})

/** Playwright's engines, or the one Safari that WebDriver drives. They need different machines. */
async function driverFor(list: readonly Engine[]): Promise<{ openSession: OpenSession; shutdown: () => Promise<void> }> {
  const { Session } = await import("./lib/session.ts")
  return { openSession: (engine) => Session.open(engine as PlaywrightEngine), shutdown: async () => {} }
}

async function sourceCommit(): Promise<string> {
  if (values.site) return Bun.file(join(values.site, "commit.txt")).text()
  return checkout ? checkoutCommit(checkout) : ""
}

interface Machine {
  readonly load1: number
  readonly runnerJobs: readonly string[]
}

function machine(): Machine {
  if (process.platform !== "linux") return { load1: loadavg()[0]!, runnerJobs: [] }
  const status = Bun.spawnSync(["bun", "/work/heavy-runner/current/status.js"], { timeout: 10_000 })
  const text = status.stdout.toString()
  const section = text.slice(text.indexOf("\nrunning:"), text.indexOf("\nwaiting:"))
  const running = section.split("\n").filter((line) => line.startsWith("  ")).map((line) => line.trim().replace(/ pid=.*/, ""))
  return { load1: loadavg()[0]!, runnerJobs: running }
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

const { openSession, shutdown } = await driverFor(engines)
const needsWaffle = targets.some((t) => t.page === "waffle")
if (needsWaffle && !values.checkout && !values.site) throw new Error("--checkout WAFFLE_CHECKOUT is required for Waffle targets")
const checkout = needsWaffle && !values.site ? values.checkout : undefined
const commit = await sourceCommit()
const site = values.site ? resolve(values.site) : undefined
const expected: Expected = site ? await Bun.file(join(site, "expected.json")).json() : buildExpected(buildInputs())
const server = await startBoardServer(site ? { site } : { checkout, commit })
const remoteScript = site ? await Bun.file(join(site, "remote.js")).text() : await buildRemoteScript()
const osServer = targets.some((t) => t.hosted && !t.livePrograms) ? await openOsServer(false) : undefined
/** The same build, but its programs come over the network from the public package host. */
const liveOsServer = targets.some((t) => t.livePrograms) ? await openOsServer(true) : undefined
const osServerOf = (target: TargetSpec): OsServer => (target.livePrograms ? liveOsServer! : osServer!)
let runSeq = 0

async function openOsServer(live: boolean): Promise<OsServer> {
  throw new Error(`Waffle OS is not part of this copy (${live})`)
}

function save(record: Record<string, unknown>): void {
  appendFileSync(join(outDir, "sessions.jsonl"), `${JSON.stringify({ label: values.label, at: new Date().toISOString(), ...record })}\n`)
}

function resetServed(): void {
  server.resetServed()
  osServer?.resetServed()
  liveOsServer?.resetServed()
}

function transfer(target: TargetSpec, local: BoardServer): { rawBytes: number; gzipBytes: number; requests: number } {
  if (target.hosted) return osServerOf(target).served()
  const counted = local.served.filter((r) => r.path !== "/js/local.js" && r.path !== "/t/")
  return {
    rawBytes: counted.reduce((sum, r) => sum + r.rawBytes, 0),
    gzipBytes: counted.reduce((sum, r) => sum + local.gzipBytes(r), 0),
    requests: counted.length,
  }
}

/** `--max-forks 0` lifts a target's limit, to find out whether it still needs one. */
function maxForks(target: TargetSpec): number | undefined {
  return values["max-forks"] === undefined ? target.maxForks : Number(values["max-forks"])
}

interface LoadOptions {
  readonly ids?: readonly CaseId[]
  readonly samples?: number
  readonly hold?: boolean
  /** Reload the page this session already shows, instead of opening it. */
  readonly reloadRun?: string
}

function pageUrl(target: TargetSpec, run: string, options: LoadOptions): string {
  const query = new URLSearchParams(target.query)
  query.set("run", run)
  if (options.ids) query.set("cases", options.ids.join(","))
  if (options.samples) query.set("samples", String(options.samples))
  if (options.hold) query.set("hold", "1")
  return `${server.url}/t/${target.page}/?${query}`
}

/** Load a page we host, and resolve with what it reports. */
async function loadLocal(session: BoardSession, target: TargetSpec, options: LoadOptions, timeoutMs: number): Promise<PageMessage> {
  const run = options.reloadRun ?? `r${process.pid}-${++runSeq}`
  if (options.reloadRun) await session.reload!()
  else await session.goto(pageUrl(target, run, options))
  const kind = options.hold ? "booted" : "result"
  const failure = options.hold ? server.wait("result", run, timeoutMs).then((m) => Promise.reject(new Error(String(m.error)))) : undefined
  failure?.catch(() => {})
  const outcomes = [server.wait(kind, run, timeoutMs), session.crashed]
  return Promise.race(failure ? outcomes.concat(failure) : outcomes)
}

async function callRemote<T>(session: BoardSession, call: () => Promise<T>, deadline: number): Promise<T> {
  for (;;) {
    try {
      return await Promise.race([call(), session.crashed])
    } catch (error) {
      // container2wasm's page reloads itself once to install its service worker.
      const reloaded = /context was destroyed|navigation|__sb|Target page/i.test(describe(error))
      if (!reloaded || Date.now() > deadline) throw error
      await Bun.sleep(100)
    }
  }
}

async function loadDemo(session: BoardSession, target: TargetSpec): Promise<Record<string, unknown>> {
  const demo = target.demo!
  const started = Date.now()
  await session.goto(target.hosted ? `${osServerOf(target).url}${demo.url}` : demo.url)
  const seen = await callRemote(
    session,
    () => session.remote<{ promptEpochMs: number; echoEpochMs: number }>(RemoteCall.WAIT_PROMPT, [demo.terminal, demo.promptTimeoutMs]),
    started + demo.promptTimeoutMs,
  )
  return { promptMs: seen.promptEpochMs - started, bootMs: seen.echoEpochMs - started }
}

function demoSuite(session: BoardSession, term: RemoteTerminal, ids: readonly CaseId[], count: number): Promise<Record<string, unknown>> {
  const call = session.remote<Record<string, unknown>>(RemoteCall.SUITE, [term, ids, count])
  return Promise.race([call, session.crashed, Bun.sleep(TIMING_TIMEOUT_MS).then(() => Promise.reject(new Error("suite timed out")))])
}

const live = new Set<BoardSession>()

async function openFor(engine: Engine, target: TargetSpec): Promise<BoardSession> {
  const session = await openSession(engine)
  live.add(session)
  if (target.demo) await session.installRemote(remoteScript)
  return session
}

async function closeSession(session: BoardSession): Promise<void> {
  live.delete(session)
  await session.close().catch((error: unknown) => console.error(`close: ${describe(error)}`))
}

async function load(session: BoardSession, target: TargetSpec, reloadRun?: string): Promise<Record<string, unknown>> {
  if (target.demo) return loadDemo(session, target)
  const report = await loadLocal(session, target, { reloadRun }, BOOT_TIMEOUT_MS)
  if (report.error) throw Object.assign(new Error(String(report.error)), { report })
  return report
}

async function withSession(
  phase: Phase,
  engine: Engine,
  target: TargetSpec,
  work: (session: BoardSession) => Promise<Record<string, unknown>>,
): Promise<boolean> {
  const before = machine()
  const startedAt = Date.now()
  const base = { phase, engine, target: target.id, commit: target.page === "waffle" ? commit : undefined }
  let session: BoardSession | undefined
  let record: Record<string, unknown> = {}
  let ok = true
  try {
    session = await openFor(engine, target)
    record = await work(session)
  } catch (error) {
    ok = false
    const screen = await session?.screenshot().catch(() => undefined)
    const shot = screen ? `fail-${engine}-${target.id}-${phase}-${process.pid}-${runSeq}.png` : undefined
    if (screen && shot) await Bun.write(join(outDir, shot), screen)
    record = { failed: describe(error), report: (error as { report?: unknown }).report, screenshot: shot }
  }
  const log = session?.log
  const opfsOnDisk = target.storage.includes("OPFS") ? session?.opfsOnDisk?.() : undefined
  const version = session ? session.version : undefined
  if (session) await closeSession(session)
  save({ ...base, version, opfsOnDisk, ...record, log, seconds: (Date.now() - startedAt) / 1000, before, after: { load1: loadavg()[0] } })
  const note = ok ? "ok" : `FAILED ${String(record.failed).split("\n")[0]!.slice(0, 200)}`
  console.log(`[board] ${engine} ${target.id} ${phase} ${((Date.now() - startedAt) / 1000).toFixed(1)}s load ${before.load1.toFixed(0)} ${note}`)
  return ok
}

function bootSession(engine: Engine, target: TargetSpec): Promise<boolean> {
  return withSession(Phase.BOOT, engine, target, async (session) => {
    resetServed()
    session.resetNetwork()
    const cold = await load(session, target)
    const coldTransfer = { local: transfer(target, server), network: await session.network() }
    const reloadRun = session.reload && target.page ? String(cold.run) : undefined
    if (!reloadRun) await session.goto("about:blank")
    await Bun.sleep(500)
    resetServed()
    session.resetNetwork()
    const warm = await load(session, target, reloadRun).catch((error: unknown) => ({ failed: describe(error) }))
    const warmTransfer = { local: transfer(target, server), network: await session.network() }
    return { cold, coldTransfer, warm, warmTransfer }
  })
}

function verify(reports: Record<string, { status: string; results: string[]; reason?: string }>): Record<string, string> {
  const wrong: Record<string, string> = {}
  for (const [id, report] of Object.entries(reports)) {
    const want = expected[id as CaseId]
    const bad = want === undefined ? undefined : report.results.find((got) => got !== want)
    if (bad !== undefined) wrong[id] = `expected ${want}, got ${bad}`
  }
  return wrong
}

async function timingPage(session: BoardSession, target: TargetSpec, ids: readonly CaseId[], count: number): Promise<Record<string, unknown>> {
  if (!target.demo) return loadLocal(session, target, { ids, samples: count }, TIMING_TIMEOUT_MS)
  await loadDemo(session, target)
  return demoSuite(session, target.demo.terminal, ids, count)
}

async function timingSessions(engine: Engine, target: TargetSpec): Promise<void> {
  for (const plan of planPages(cases, samples, maxForks(target))) {
    await withSession(Phase.TIMING, engine, target, async (session) => {
      const report = await timingPage(session, target, plan.ids, plan.samples)
      if (report.error) throw Object.assign(new Error(String(report.error)), { report })
      const meta = report.meta as { check?: string } | undefined
      const wrong = verify(report.cases as never)
      if (meta?.check && meta.check !== expected.check) wrong.check = `inputs differ: ${meta.check}`
      return { report, wrong }
    })
  }
}

async function settledPss(): Promise<number> {
  const seen: number[] = []
  for (let i = 0; i < 3; i++) {
    await Bun.sleep(1000)
    seen.push(browserPss().bytes)
  }
  return seen.toSorted((a, b) => a - b)[1]!
}

/** One sample of everything the guest can do. A guest with a fork limit needs several pages for that. */
async function memorySessions(engine: Engine, target: TargetSpec): Promise<void> {
  const ids = cases.filter((id) => id !== CaseId.CLEAR20 && !target.hangs?.includes(id))
  const plans = target.bootOnly ? [{ ids: [], samples: 1 }] : planPages(ids, 1, maxForks(target))
  for (const [page, plan] of plans.entries()) await memorySession(engine, target, plan.ids, `${page + 1}/${plans.length}`)
}

function memorySession(engine: Engine, target: TargetSpec, ids: readonly CaseId[], page: string): Promise<boolean> {
  return withSession(Phase.MEMORY, engine, target, async (session) => {
    await session.goto("about:blank")
    const blankBytes = await settledPss()
    if (target.demo) {
      await loadDemo(session, target)
      const promptBytes = await settledPss()
      if (target.bootOnly) return { page, blankBytes, promptBytes }
      const poller = new PssPoller(500)
      const report = await demoSuite(session, target.demo.terminal, ids, 1).catch((error: unknown) => ({ failed: describe(error) }))
      return { page, blankBytes, promptBytes, ...poller.stop(), report }
    }
    const booted = await loadLocal(session, target, { ids, samples: 1, hold: true }, BOOT_TIMEOUT_MS)
    const promptBytes = await settledPss()
    const poller = new PssPoller(500)
    server.release(booted.run)
    const finished = await Promise.race([server.wait("result", booted.run, TIMING_TIMEOUT_MS), session.crashed]).catch(
      (error: unknown) => ({ failed: describe(error) }),
    )
    return { page, blankBytes, promptBytes, ...poller.stop(), report: finished }
  })
}

async function main(): Promise<void> {
  const failures = new Map<string, number>()
  const dead = (engine: Engine, target: TargetSpec): boolean => (failures.get(`${engine}:${target.id}`) ?? 0) >= 2
  const rounds = Math.max(...targets.map((t) => Number(values.boots ?? t.coldBoots)))
  // The first launch reads the browser itself from disk. Nobody's cold boot should pay for that.
  for (const engine of engines) await closeSession(await openSession(engine))
  if (phases.includes(Phase.BOOT)) {
    for (let round = 0; round < rounds; round++) {
      for (const engine of engines) {
        // Rotate, so no target is always first.
        for (const target of targets.slice(round % targets.length).concat(targets.slice(0, round % targets.length))) {
          if (round >= Number(values.boots ?? target.coldBoots) || dead(engine, target)) continue
          const ok = await bootSession(engine, target)
          const key = `${engine}:${target.id}`
          failures.set(key, ok ? 0 : (failures.get(key) ?? 0) + 1)
        }
      }
    }
  }
  const alive = engines.flatMap((engine) => targets.filter((t) => !dead(engine, t)).map((target) => ({ engine, target })))
  if (phases.includes(Phase.TIMING)) {
    for (let round = 0; round < Math.max(2, Number(values.rounds)); round++) {
      for (const { engine, target } of alive) if (round < Math.max(target.timingSessions, Number(values.rounds))) await timingSessions(engine, target)
    }
  }
  if (phases.includes(Phase.MEMORY)) {
    for (let round = 0; round < Number(values.rounds); round++) {
      for (const { engine, target } of alive) await memorySessions(engine, target)
    }
  }
}

async function finish(): Promise<void> {
  await Promise.allSettled(Array.from(live, closeSession))
  await shutdown().catch((error: unknown) => console.error(`shutdown: ${describe(error)}`))
  await server.stop()
  await osServer?.stop()
  await liveOsServer?.stop()
}
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
  process.once(signal, () => void finish().finally(() => process.exit(130)))
}
try {
  save({ phase: "start", argv: process.argv.slice(2), commit, machine: machine(), cpus: navigator.hardwareConcurrency, osRelease: `${release()} ${process.platform}` })
  await main()
} finally {
  await finish()
}
process.exit(0)
