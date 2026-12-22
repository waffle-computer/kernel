import assert from "node:assert/strict"
import { isDeepStrictEqual } from "node:util"
import type { Page } from "playwright"
import { OwnerPageType } from "../proc/owner/message-types.js"
import { ProcessExitKind, Signal } from "../proc/types.js"
import { runIsolatedPages } from "./isolated-page-runner.js"
import { inTabs } from "./isolated-tabs.js"
import { SLEPT, WOKE } from "./sleep-observer.js"
import { DISPOSED, WakeAction, type LoadingReport } from "./worker-loading-browser.js"
import {
  PROGRAM,
  RESTORE_SOURCE,
  sleeper,
  SLEEP_SOURCE,
  WORKER,
  WORKER_SOURCE,
  workerScripts,
} from "./worker-loading-scripts.js"

// A wake can be cancelled at any moment until the owner commits it. Each check holds the first
// waking Worker at one stage and then disposes the runtime, stops and continues the program, kills
// it, lets what it waits for fail, or lets it arrive late. Whatever the stage, the page must be able
// to prove that the Worker ended: the program reads its line in another Worker or ends as it was
// told to, a second run works, and the runtime disposes.

const PAGE = "page/worker-loading-browser.js"
const HOLD = "hold"
const HANG_MS = 30_000

const WakeStage = {
  /** The Worker exists, with its start message on the way. Its script has not arrived. */
  ENTRY: "entry",
  /** The entry has arrived and takes no message yet. */
  START: "start",
  /** The Worker has its start message and is naming itself to the page. */
  NAME: "name",
  CODE: "code",
  /** The Worker has claimed its image and loads what a wake needs. */
  SLEEP: "sleep",
  RESTORE: "restore",
  /** The Worker reported that it is ready, and the page has not heard it. */
  READY: "ready",
  /** The owner committed the wake. */
  COMMITTED: "committed",
} as const
type WakeStage = (typeof WakeStage)[keyof typeof WakeStage]

const CANCELS = [WakeAction.DISPOSE, WakeAction.STOP, WakeAction.KILL] as const
/** `worker-loading` fails each script after the entry, so only what it leaves out fails here. */
const CELLS: readonly (readonly [WakeStage, readonly WakeAction[]])[] = [
  [WakeStage.ENTRY, [...CANCELS, WakeAction.FAIL, WakeAction.LATE]],
  [WakeStage.START, CANCELS],
  [WakeStage.NAME, [...CANCELS, WakeAction.FAIL, WakeAction.LATE]],
  [WakeStage.CODE, [...CANCELS, WakeAction.LATE]],
  [WakeStage.SLEEP, [...CANCELS, WakeAction.LATE]],
  [WakeStage.RESTORE, [...CANCELS, WakeAction.LATE]],
  [WakeStage.READY, CANCELS],
  [WakeStage.COMMITTED, CANCELS],
]

const { files, paths } = workerScripts
/** The script whose request a stage holds. */
const heldScripts: ReadonlyMap<WakeStage, string | undefined> = new Map([
  [WakeStage.ENTRY, WORKER],
  [WakeStage.CODE, paths.get(WORKER_SOURCE)],
  [WakeStage.SLEEP, paths.get(SLEEP_SOURCE)],
  [WakeStage.RESTORE, paths.get(RESTORE_SOURCE)],
])
for (const [stage, script] of heldScripts) assert.ok(script, `${stage} has a script of its own`)

/** Code put in front of the entry, which a stage without a request of its own waits in. */
function prefix(stage: WakeStage, hold: string): string {
  const waits = `if (!(await fetch(${JSON.stringify(hold)})).ok) throw new Error("refused")`
  if (stage === WakeStage.START) return `${waits}\n`
  return `{
    const query = navigator.locks.query.bind(navigator.locks)
    navigator.locks.query = async () => { ${waits}; return query() }
  }\n`
}

/** One tab's first waking Worker. */
interface Held {
  readonly stage: WakeStage
  readonly reached: PromiseWithResolvers<void>
  /** Whether what the Worker waits for arrives. Pending for as long as it does not. */
  readonly answer: PromiseWithResolvers<boolean>
  used: boolean
}
/** By the directory a tab loads everything from, once its program sleeps. */
const holds = new Map<string, Held>()

async function heldAnswer(held: Held, body: BodyInit | undefined, headers: Headers) {
  held.reached.resolve()
  const arrives = await held.answer.promise
  if (arrives) return new Response(body, { headers })
  return new Response("unavailable", { status: 503, headers })
}

function route(
  path: string,
  given: Record<string, string>,
): Response | undefined | Promise<Response | undefined> {
  const [, directory = "", ...rest] = path.split("/")
  // The page starts its Workers by the names of their sources.
  const script = rest.join("/").replace(/\.ts$/, ".js")
  if (script === PROGRAM) return new Response(sleeper.bytes, { headers: given })
  const headers = new Headers({ ...given, "Cache-Control": "no-store" })
  const held = holds.get(directory)
  if (held && script === HOLD) return heldAnswer(held, "", headers)
  const file = files.get(script)
  if (!file) return undefined
  if (!held || held.used) return new Response(file, { headers })
  if (script === heldScripts.get(held.stage)) {
    held.used = true
    return heldAnswer(held, file, headers)
  }
  if (script !== WORKER || (held.stage !== WakeStage.START && held.stage !== WakeStage.NAME))
    return new Response(file, { headers })
  held.used = true
  const hold = `/${directory}/${HOLD}`
  return new Response(new Blob([prefix(held.stage, hold), file]), { headers })
}

const [first, next] = ["Q", "Z"].map((line) => {
  const code = line.charCodeAt(0)
  return { kind: ProcessExitKind.EXITED, code, status: code }
})
const KILLED = {
  kind: ProcessExitKind.SIGNALED,
  code: Signal.SIGKILL,
  status: 128 + Signal.SIGKILL,
}
const REJECTED = [OwnerPageType.WAKE_REQUEST, OwnerPageType.WAKE_REJECTED]

function expectedTrace(stage: WakeStage, action: WakeAction): readonly string[] {
  if (stage === WakeStage.COMMITTED || action === WakeAction.LATE) return SLEPT.concat(WOKE)
  if (action === WakeAction.DISPOSE) return SLEPT.concat(REJECTED)
  if (action === WakeAction.KILL) return SLEPT.concat(OwnerPageType.WAKE_REQUEST)
  return SLEPT.concat(REJECTED, WOKE)
}

function expectedExits(action: WakeAction): readonly unknown[] {
  if (action === WakeAction.DISPOSE) return []
  // The line that was to wake a killed program is still there for the next run.
  if (action === WakeAction.KILL) return [KILLED, first]
  return [first, next]
}

function faults(stage: WakeStage, action: WakeAction, report: LoadingReport): string[] {
  const found: string[] = []
  const { exits, trace, disposal } = report
  if (!isDeepStrictEqual(exits, expectedExits(action)))
    found.push(`the runs ended as ${JSON.stringify(exits)}`)
  const expected = expectedTrace(stage, action)
  if (!isDeepStrictEqual(trace, expected))
    found.push(`the program went through ${trace.join(", ")}`)
  if (disposal !== DISPOSED) found.push(`disposal ended in ${disposal}`)
  return found
}

/** Wakes the sleeping program and returns once its first Worker is at `stage`. */
async function reach(tab: Page, url: string, stage: WakeStage, held: Held): Promise<void> {
  if (stage === WakeStage.READY || stage === WakeStage.COMMITTED) {
    await tab.evaluate(
      async ([url, ready]) => {
        const tests: typeof import("./worker-loading-browser.js") = await import(url)
        return ready ? tests.wakeUntilReady() : tests.wakeAndCommit()
      },
      [url, stage === WakeStage.READY] as const,
    )
    return
  }
  await tab.evaluate(async (url) => {
    const tests: typeof import("./worker-loading-browser.js") = await import(url)
    tests.wake()
  }, url)
  const late = setTimeout(
    () => held.reached.reject(new Error(`no waking Worker reached ${stage}`)),
    HANG_MS,
  )
  await held.reached.promise.finally(() => clearTimeout(late))
}

async function check(tab: Page, stage: WakeStage, action: WakeAction): Promise<string[]> {
  const directory = `${stage}-${action}`
  const url = `/${directory}/${PAGE}`
  await tab.evaluate(
    async ([url, wasm, receipt]) => {
      const tests: typeof import("./worker-loading-browser.js") = await import(url)
      await tests.fallAsleep(wasm, receipt)
    },
    [url, `/${directory}/${PROGRAM}`, sleeper.receipt] as const,
  )
  const held: Held = {
    stage,
    reached: Promise.withResolvers(),
    answer: Promise.withResolvers(),
    used: false,
  }
  holds.set(directory, held)
  await reach(tab, url, stage, held)
  if (action === WakeAction.LATE) held.answer.resolve(true)
  if (action === WakeAction.FAIL) held.answer.resolve(false)
  const report = await tab.evaluate(
    async ([url, action, committed]) => {
      const tests: typeof import("./worker-loading-browser.js") = await import(url)
      return tests.act(action, committed)
    },
    [url, action, stage === WakeStage.COMMITTED] as const,
  )
  const found = faults(stage, action, report)
  console.log(JSON.stringify({ stage, action, ...report, faults: found }))
  return found.map((fault) => `${action} at ${stage}: ${fault}`)
}

const cells = CELLS.flatMap(([stage, actions]) => actions.map((action) => [stage, action] as const))

await runIsolatedPages({
  label: "wake-stages-browser",
  port: 0,
  sources: {},
  route,
  names: process.argv.length > 2 ? process.argv.slice(2) : ["chromium"],
  async evaluate(tab, { url }) {
    holds.clear()
    const checks = cells.map(
      ([stage, action]) =>
        (tab: Page) =>
          check(tab, stage, action),
    )
    const found = await inTabs(tab.context(), url, checks).finally(() => {
      for (const { answer } of holds.values()) answer.resolve(false)
    })
    if (found.length) throw new Error(found.join("\n"))
    return { cells: cells.length }
  },
})
