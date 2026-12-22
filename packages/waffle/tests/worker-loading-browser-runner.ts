import assert from "node:assert/strict"
import { isDeepStrictEqual } from "node:util"
import type { Page } from "playwright"
import { OwnerPageType } from "../proc/owner/message-types.js"
import { ProcessExitKind } from "../proc/types.js"
import { runIsolatedPages } from "./isolated-page-runner.js"
import { inTabs } from "./isolated-tabs.js"
import { SLEPT, WOKE } from "./sleep-observer.js"
import { DISPOSED, type LoadingReport } from "./worker-loading-browser.js"
import {
  closure,
  PROGRAM,
  sleeper,
  SLEEP_SOURCE,
  WORKER,
  WORKER_CODE,
  WORKER_SOURCE,
  workerScripts,
} from "./worker-loading-scripts.js"

// A program Worker fetches its code before it runs anything. Here each script that a waking Worker
// asks for fails to arrive once, in a tab of its own, and so does the code of a Worker that starts a
// program. The page has to prove that the Worker ended, wake the program in another one, and dispose
// the runtime afterwards. Bun trusts its own Worker close event as that proof, so only a browser
// shows a Worker the page could not identify.

const PAGE = "page/worker-loading-browser.js"
/** The first character of each line the page types, which the program exits with. */
const READS = ["Q", "Z"].map((line) => line.charCodeAt(0))

const { files, paths, needs } = workerScripts
const workerCode = paths.get(WORKER_SOURCE)
const sleepCode = paths.get(SLEEP_SOURCE)
assert.ok(workerCode && sleepCode, "the Worker's code and its sleep code load on their own")
/** The entry names its Worker and has to arrive. `wake-stages` covers one that does not. */
const entry = closure(needs, WORKER)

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
    const lazy = Array.from(new Set(control.requested)).filter((script) => !entry.has(script))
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
