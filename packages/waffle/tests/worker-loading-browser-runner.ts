import assert from "node:assert/strict"
import { posix, resolve } from "node:path"
import { isDeepStrictEqual } from "node:util"
import type { BrowserContext, Page } from "playwright"
import { OwnerPageType } from "../proc/owner/message-types.js"
import { ProcessExitKind } from "../proc/types.js"
import { navigateTestPage } from "../testing/browser-navigation.js"
import { runIsolatedPages } from "./isolated-page-runner.js"
import { SLEPT, WOKE } from "./sleep-observer.js"
import { DISPOSED, type LoadingReport } from "./worker-loading-browser.js"
import { prepareSleepLeaf } from "./sleep-worker-fixture.js"

// A program Worker fetches its code before it runs anything. Here each script that a waking Worker
// asks for fails to arrive once, in a tab of its own, and so does the code of a Worker that starts a
// program. The page has to prove that the Worker ended, wake the program in another one, and dispose
// the runtime afterwards. Bun trusts its own Worker close event as that proof, so only a browser
// shows a Worker the page could not identify.

const ROOT = resolve(import.meta.dir, "..")
const PROGRAM = "sleep-read.wasm"
const PAGE = "page/worker-loading-browser.js"
const WORKER = "preview1-worker.js"
/** Where the program Worker's lazily loaded scripts are served. */
const WORKER_CODE = "program/"
const WORKER_SOURCE = "browser/worker.ts"
const SLEEP_SOURCE = "browser/worker/sleep/worker-sleep.ts"
const LIFETIME_SOURCE = "browser/worker/lifetime.ts"
/** The first character of each line the page types, which the program exits with. */
const READS = ["Q", "Z"].map((line) => line.charCodeAt(0))
const STATIC_IMPORT = "import-statement"
/** Tabs open at once. Each spends most of its time waiting for its program to fall asleep. */
const TABS = 6

interface Scripts {
  readonly files: ReadonlyMap<string, Blob>
  /** The script a source module became, for modules loaded on their own. */
  readonly paths: ReadonlyMap<string, string>
  /** The scripts a script needs before it runs. */
  readonly needs: ReadonlyMap<string, readonly string[]>
}

/** Builds `entries` and what they load into `directory`. With `atRoot` the entries stay outside it. */
async function bundle(
  entries: readonly string[],
  directory: string,
  atRoot = false,
): Promise<Scripts> {
  const { success, logs, outputs, metafile } = await Bun.build({
    entrypoints: entries.map((entry) => resolve(ROOT, entry)),
    root: ROOT,
    target: "browser",
    splitting: true,
    metafile: true,
    naming: {
      entry: `${atRoot ? "" : directory}[name].js`,
      chunk: `${directory}[name]-[hash].js`,
    },
  })
  if (!success || !metafile) throw new AggregateError(logs, `Failed to build ${entries.join(", ")}`)
  const paths = new Map<string, string>()
  const needs = new Map<string, readonly string[]>()
  for (const [output, { entryPoint, imports }] of Object.entries(metafile.outputs)) {
    const script = posix.normalize(output)
    if (entryPoint) paths.set(entryPoint, script)
    const required = imports.filter(({ kind }) => kind === STATIC_IMPORT)
    needs.set(
      script,
      required.map(({ path }) => posix.normalize(path)),
    )
  }
  const files = new Map(outputs.map((output) => [posix.normalize(output.path), output]))
  return { files, paths, needs }
}

/** `script` and every script it needs, directly or not. */
function closure(scripts: Scripts, script: string, found = new Set<string>()): Set<string> {
  if (found.has(script)) return found
  found.add(script)
  for (const needed of scripts.needs.get(script) ?? []) closure(scripts, needed, found)
  return found
}

const [program, services, page, sleeper] = await Promise.all([
  bundle(["browser/preview1-worker.ts"], WORKER_CODE, true),
  bundle(
    [
      "browser/fs-worker.ts",
      "browser/process-owner-worker.ts",
      "browser/notification-worker.ts",
      "browser/display/service-worker.ts",
    ],
    "services/",
    true,
  ),
  bundle(["tests/worker-loading-browser.ts"], "page/"),
  prepareSleepLeaf(),
])
const files = new Map([program, services, page].flatMap((scripts) => Array.from(scripts.files)))
const workerCode = program.paths.get(WORKER_SOURCE)
const sleepCode = program.paths.get(SLEEP_SOURCE)
assert.ok(workerCode && sleepCode, "the Worker's code and its sleep code load on their own")
/** Without these a Worker cannot identify itself, so nothing can prove that it ended. */
const identifying = closure(program, WORKER)
const lifetimeCode = program.paths.get(LIFETIME_SOURCE)
if (lifetimeCode) closure(program, lifetimeCode, identifying)

/** What one tab's program Workers ask for. */
interface Loads {
  readonly requested: string[]
  /** The script that fails to arrive the first time. */
  readonly missing: string | undefined
}
/** By the directory a tab loads everything from, once its loads are watched. */
const watched = new Map<string, Loads>()

function watch(directory: string, missing?: string): Loads {
  const loads: Loads = { requested: [], missing }
  watched.set(directory, loads)
  return loads
}

function route(path: string, headers: Record<string, string>): Response | undefined {
  const [, directory = "", ...rest] = path.split("/")
  // The page starts its Workers by the names of their sources.
  const script = rest.join("/").replace(/\.ts$/, ".js")
  if (script === PROGRAM) return new Response(sleeper.bytes, { headers })
  const file = files.get(script)
  if (!file) return undefined
  const uncached = { ...headers, "Cache-Control": "no-store" }
  const loads = watched.get(directory)
  if (!loads || !script.startsWith(WORKER_CODE)) return new Response(file, { headers: uncached })
  const again = loads.requested.includes(script)
  loads.requested.push(script)
  if (again || script !== loads.missing) return new Response(file, { headers: uncached })
  return new Response("unavailable", { status: 503, headers: uncached })
}

type Outcome = LoadingReport & Loads

const at = (directory: string) =>
  [`/${directory}/${PAGE}`, `/${directory}/${PROGRAM}`, sleeper.receipt] as const

/** Wakes a program in Workers that miss `missing` the first time. */
async function wake(tab: Page, directory: string, missing?: string): Promise<Outcome> {
  await tab.evaluate(async ([url, wasm, receipt]) => {
    const tests: typeof import("./worker-loading-browser.js") = await import(url)
    await tests.fallAsleep(wasm, receipt)
  }, at(directory))
  const loads = watch(directory, missing)
  const report = await tab.evaluate(async ([url]) => {
    const tests: typeof import("./worker-loading-browser.js") = await import(url)
    return tests.wakeAndDispose()
  }, at(directory))
  return { ...loads, ...report }
}

/** Starts a program twice, in Workers that miss `missing` the first time. */
async function launch(tab: Page, directory: string, missing: string): Promise<Outcome> {
  const loads = watch(directory, missing)
  const report = await tab.evaluate(async ([url, wasm, receipt]) => {
    const tests: typeof import("./worker-loading-browser.js") = await import(url)
    return tests.launchAndDispose(wasm, receipt)
  }, at(directory))
  return { ...loads, ...report }
}

const [first, next] = READS.map((code) => ({ kind: ProcessExitKind.EXITED, code, status: code }))
const ONE_WAKE = SLEPT.concat(WOKE)
/** The first Worker ends before it takes the program over, and a second one wakes it. */
const TWO_WAKES = SLEPT.concat(OwnerPageType.WAKE_REQUEST, OwnerPageType.WAKE_REJECTED, WOKE)

function wakeFaults({ exits, disposal, trace, missing }: Outcome): string[] {
  const found: string[] = []
  if (!isDeepStrictEqual(exits, [first, next]))
    found.push(`the program read its lines as ${JSON.stringify(exits)}`)
  if (!isDeepStrictEqual(trace, missing ? TWO_WAKES : ONE_WAKE))
    found.push(`the program went through ${trace.join(", ")}`)
  if (disposal !== DISPOSED) found.push(`disposal ended in ${disposal}`)
  return found
}

function launchFaults({ exits: [failed, second], disposal }: Outcome): string[] {
  const found: string[] = []
  if (typeof failed === "string" || failed?.kind !== ProcessExitKind.START_FAILED)
    found.push(`the first start ended in ${JSON.stringify(failed)}`)
  if (!isDeepStrictEqual(second, first))
    found.push(`the second start ended in ${JSON.stringify(second)}`)
  if (disposal !== DISPOSED) found.push(`disposal ended in ${disposal}`)
  return found
}

/** Runs `checks` in tabs of their own, a few at a time, and returns every fault they find. */
async function inTabs(
  context: BrowserContext,
  url: string,
  checks: readonly ((tab: Page) => Promise<string[]>)[],
): Promise<string[]> {
  const faults: string[] = []
  const left = checks.values()
  async function runTab() {
    for (const check of left) {
      const tab = await context.newPage()
      await navigateTestPage(tab, url)
      faults.push(...(await check(tab)))
      await tab.close()
    }
  }
  await Promise.all(Array.from({ length: TABS }, runTab))
  return faults
}

function record(kind: string, { missing, exits, trace }: Outcome, faults: string[]): string[] {
  console.log(JSON.stringify({ kind, missing, exits, trace, faults }))
  return faults.map((fault) => `${kind} without ${missing}: ${fault}`)
}

await runIsolatedPages({
  label: "worker-loading-browser",
  port: 0,
  sources: {},
  route,
  names: process.argv.length > 2 ? process.argv.slice(2) : ["chromium"],
  async evaluate(tab, { url }) {
    const control = await wake(tab, "control")
    assert.deepEqual(wakeFaults(control), [])
    assert.ok(control.requested.includes(sleepCode), "the waking Worker loads the sleep code")
    const lazy = Array.from(new Set(control.requested)).filter((script) => !identifying.has(script))
    const wakes = lazy.map((missing, index) => async (tab: Page) => {
      const outcome = await wake(tab, `wake-${index}`, missing)
      return record("wake", outcome, wakeFaults(outcome))
    })
    const start = async (tab: Page) => {
      const outcome = await launch(tab, "launch", workerCode)
      return record("start", outcome, launchFaults(outcome))
    }
    const faults = await inTabs(tab.context(), url, wakes.concat(start))
    if (faults.length) throw new Error(faults.join("\n"))
    return { scripts: lazy.length }
  },
})
