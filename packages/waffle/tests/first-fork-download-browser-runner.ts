import { isDeepStrictEqual } from "node:util"
import type { ConsoleMessage, Page } from "playwright"
import { EIO } from "../core/control/errno.js"
import { RuntimeFileFailure } from "../core/control/runtime-file-error.js"
import { Signal } from "../proc/types.js"
import { buildFirstForkGuest } from "./fixtures/first-fork-guest.js"
import {
  DRIVER,
  FORKED_CHILD_STATUS,
  LAUNCHER_FAILURE,
  STALLED,
  StallEnd,
  type FileFailure,
  type ForkPlan,
} from "./fixtures/first-fork-protocol.js"
import { greedyDriver, recursiveStart } from "./fixtures/wrong-drivers.js"
import { engines, runIsolatedPages } from "./isolated-page-runner.js"
import { runtimeHostRoutes } from "./runtime-host-sources.js"

// What the page and the guest see when the first fork's driver does not download, per engine.
const WASM_HEADERS = { "Content-Type": "application/wasm" }
const CACHEABLE = { "Cache-Control": "public, max-age=3600" }
const EMPTY_MODULE = new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0])

/** What the server does with one request for the driver. */
const Answer = {
  FILE: "file",
  /** The connection drops before a response. */
  DROP: "drop",
  /** The connection drops halfway through the body. */
  CUT: "cut",
  /** The server accepts the request and never answers. */
  SILENT: "silent",
  /** The server stops halfway through the body and keeps the connection. */
  STALL: "stall",
  UNAVAILABLE: "unavailable",
  MISSING: "missing",
  /** A host that answers every unknown path with its app page. */
  APP_PAGE: "app-page",
  /** WebAssembly, but not the driver. */
  OTHER_MODULE: "other-module",
  /** A driver that needs more memory than the runtime gives it. */
  GREEDY_DRIVER: "greedy-driver",
  /** A module that calls itself without end as it starts. */
  RECURSIVE_MODULE: "recursive-module",
} as const
type Answer = (typeof Answer)[keyof typeof Answer]

interface Case {
  readonly name: string
  /** One per request the page is expected to make. */
  readonly answers: readonly Answer[]
  readonly batches: ForkPlan["batches"]
  readonly stall?: StallEnd
  readonly codes: readonly number[]
  readonly failures: readonly Omit<FileFailure, "url">[]
  readonly launcherFails?: boolean
}

const FORKED = FORKED_CHILD_STATUS
const { UNREACHABLE, REFUSED, INVALID } = RuntimeFileFailure
const missing = { reason: REFUSED, status: 404, hasCause: false }
const wrongPage = { reason: INVALID, status: 200, hasCause: true }
const wrongModule = { reason: INVALID, status: 200, hasCause: false }
const wrongDriver = { reason: INVALID, status: 200, hasCause: true }
const dropped = { reason: UNREACHABLE, status: undefined, hasCause: true }
const stalledPartway = { reason: UNREACHABLE, status: 200, hasCause: true }

const cases: readonly Case[] = [
  {
    name: "a dropped request is sent again",
    answers: [Answer.DROP, Answer.FILE],
    batches: [[0]],
    codes: [FORKED],
    failures: [],
  },
  {
    name: "a body cut short is requested again",
    answers: [Answer.CUT, Answer.FILE],
    batches: [[0]],
    codes: [FORKED],
    failures: [],
  },
  {
    name: "a server error is requested again",
    answers: [Answer.UNAVAILABLE, Answer.FILE],
    batches: [[0]],
    codes: [FORKED],
    failures: [],
  },
  {
    name: "a missing file reaches the page after one request",
    answers: [Answer.MISSING],
    batches: [[0]],
    codes: [EIO],
    failures: [missing],
  },
  {
    name: "a host's app page reaches the page after one request",
    answers: [Answer.APP_PAGE],
    batches: [[0]],
    codes: [EIO],
    failures: [wrongPage],
  },
  {
    name: "a second drop reaches the page, and a later fork works",
    answers: [Answer.DROP, Answer.DROP, Answer.FILE],
    batches: [[0], [0]],
    codes: [EIO, FORKED],
    failures: [dropped],
  },
  {
    name: "a fork whose page code does not load fails, and a later fork works",
    answers: [Answer.FILE],
    batches: [[0], [0]],
    codes: [EIO, FORKED],
    failures: [],
    launcherFails: true,
  },
  {
    name: "two forks at once share one download",
    answers: [Answer.FILE],
    batches: [[0, 1]],
    codes: [FORKED, FORKED],
    failures: [],
  },
]

/** The browser may keep each of these answers for an hour. */
const cachedCases: readonly Case[] = [
  {
    name: "a fork after a server that never answers works",
    answers: [Answer.SILENT, Answer.FILE],
    batches: [[0], [0]],
    stall: StallEnd.LIMIT,
    codes: [EIO, FORKED],
    failures: [dropped],
  },
  {
    name: "a fork after a server that stops partway works",
    answers: [Answer.STALL, Answer.FILE],
    batches: [[0], [0]],
    stall: StallEnd.LIMIT,
    codes: [EIO, FORKED],
    failures: [stalledPartway],
  },
  {
    name: "two forks that wait for a stalled download get one report",
    answers: [Answer.STALL, Answer.FILE],
    batches: [[0, 1], [0]],
    stall: StallEnd.LIMIT,
    codes: [EIO, EIO, FORKED],
    failures: [stalledPartway],
  },
  {
    name: "a program killed during a stalled download is not reported",
    answers: [Answer.STALL, Answer.FILE],
    batches: [[0], [0]],
    stall: StallEnd.KILL,
    codes: [Signal.SIGKILL, FORKED],
    failures: [],
  },
  {
    name: "a cached server error is requested again",
    answers: [Answer.UNAVAILABLE, Answer.FILE],
    batches: [[0]],
    codes: [FORKED],
    failures: [],
  },
  {
    name: "a fork after a cached 404 works",
    answers: [Answer.MISSING, Answer.FILE],
    batches: [[0], [0]],
    codes: [EIO, FORKED],
    failures: [missing],
  },
  {
    name: "a fork after a cached app page works",
    answers: [Answer.APP_PAGE, Answer.FILE],
    batches: [[0], [0]],
    codes: [EIO, FORKED],
    failures: [wrongPage],
  },
  {
    name: "a fork after another module works",
    answers: [Answer.OTHER_MODULE, Answer.FILE],
    batches: [[0], [0]],
    codes: [EIO, FORKED],
    failures: [wrongModule],
  },
  {
    name: "a fork after a driver that needs more memory works",
    answers: [Answer.GREEDY_DRIVER, Answer.FILE],
    batches: [[0], [0]],
    codes: [EIO, FORKED],
    failures: [wrongDriver],
  },
  {
    name: "a fork after a module that runs out of stack works",
    answers: [Answer.RECURSIVE_MODULE, Answer.FILE],
    batches: [[0], [0]],
    codes: [EIO, FORKED],
    failures: [wrongDriver],
  },
]

const guests = await Promise.all([0, 1].map(buildFirstForkGuest))
const manifest = guests.map(({ receipt }) => receipt)
const driver = await Bun.file(new URL("../interrupt/wafflify.wasm", import.meta.url)).bytes()
/** What is left of the current case's answers, and the requests it made. */
let answers: Answer[] = []
let requests = 0
let stalled = Promise.withResolvers<void>()

function start(planned: readonly Answer[]): void {
  answers = Array.from(planned)
  requests = 0
  stalled = Promise.withResolvers()
}

/** The answer to a request that the server leaves open. */
function silence(): Promise<never> {
  stalled.resolve()
  return new Promise(() => {})
}

const cut = (body: ReadableStreamDefaultController) =>
  body.error(new Error("This test cuts the body short"))

/** Half of the driver, and then what `stop` does. */
function halfBody(
  stop: (body: ReadableStreamDefaultController) => Promise<void> | void,
): ReadableStream<Uint8Array> {
  let sent = false
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (sent) return stop(controller)
      sent = true
      controller.enqueue(driver.subarray(0, driver.byteLength / 2))
    },
  })
}

function driverResponse(headers: Record<string, string>): Response | Promise<Response> {
  requests++
  const cacheable = { ...headers, ...CACHEABLE }
  const wasm = { headers: { ...cacheable, ...WASM_HEADERS } }
  switch (answers.shift()) {
    case Answer.FILE:
      return new Response(driver, wasm)
    case Answer.CUT:
      return new Response(halfBody(cut), wasm)
    case Answer.SILENT:
      return silence()
    case Answer.STALL:
      return new Response(halfBody(silence), wasm)
    case Answer.OTHER_MODULE:
      return new Response(EMPTY_MODULE, wasm)
    case Answer.GREEDY_DRIVER:
      return new Response(greedyDriver(driver), wasm)
    case Answer.RECURSIVE_MODULE:
      return new Response(recursiveStart, wasm)
    case Answer.APP_PAGE:
      return new Response("<!doctype html>", {
        headers: { ...cacheable, "Content-Type": "text/html" },
      })
    case Answer.UNAVAILABLE:
      return new Response(null, { status: 503, headers: cacheable })
    case Answer.MISSING:
      return new Response(null, { status: 404, headers: cacheable })
    case Answer.DROP:
    case undefined:
      return new Response(null, { status: 410, headers })
  }
}

const runForks = (page: Page, forkPlan: ForkPlan) =>
  page.evaluate(async (plan) => {
    const path = "/tests.js"
    const fixture: typeof import("./first-fork-download-browser.js") = await import(path)
    const receipts: never[] = await (await fetch("/guests.json")).json()
    const loaded = await Promise.all(
      receipts.map(async (receipt, index) => {
        const response = await fetch(`/guest-${index}.wasm`)
        return { bytes: new Uint8Array(await response.arrayBuffer()), receipt }
      }),
    )
    return fixture.runFirstForks(loaded, plan)
  }, forkPlan)

/** Runs one case, and describes what went wrong. */
async function wrongIn(page: Page, url: string, expected: Case): Promise<string[]> {
  const { name, batches, codes, failures, launcherFails } = expected
  const partway = expected.answers[0] === Answer.STALL
  const stall = expected.stall && { end: expected.stall, partway }
  start(expected.answers)
  const plan = { batches, stall, launcherFails, observe: true }
  const seen = { ...(await runForks(page, plan)), requests }
  const reported = failures.map((failure) => ({ url: new URL(DRIVER, url).href, ...failure }))
  const errors = launcherFails ? [LAUNCHER_FAILURE] : []
  const wanted = { codes, failures: reported, errors, requests: expected.answers.length }
  return isDeepStrictEqual(seen, wanted) ? [] : [`${name}: ${JSON.stringify(seen)}`]
}

/** Without `onError` the console names the file. */
async function wrongInConsole(page: Page): Promise<string[]> {
  const logged: ConsoleMessage[] = []
  page.on("console", (message) => logged.push(message))
  start([Answer.MISSING])
  const { codes } = await runForks(page, { batches: [[0]], observe: false })
  // Firefox puts only "Error" in the message's own text, so read what was logged.
  const args = logged.flatMap((message) => message.args())
  const errors = await Promise.all(args.map((arg) => arg.evaluate((value) => String(value))))
  const named = errors.some((text) => text.includes("RuntimeFileError") && text.includes(DRIVER))
  if (codes[0] === EIO && named) return []
  return [`the console names the file: ${JSON.stringify({ codes, errors })}`]
}

/** The first request may use a copy the browser already has. WebKit does not keep this one. */
async function wrongWithCopy(page: Page): Promise<string[]> {
  start([Answer.FILE])
  await page.evaluate(async (path) => void (await (await fetch(path)).arrayBuffer()), DRIVER)
  const { codes } = await runForks(page, { batches: [[0]], observe: true })
  if (codes[0] === FORKED && requests === 1) return []
  return [`the browser's copy is used: ${JSON.stringify({ codes, requests })}`]
}

await runIsolatedPages({
  label: "first-fork-download-browser",
  port: 0,
  sources: { "/tests.js": "first-fork-download-browser.ts", ...runtimeHostRoutes },
  route(path, headers) {
    if (path === "/guests.json") return Response.json(manifest, { headers })
    if (path === DRIVER) return driverResponse(headers)
    if (path === STALLED) return stalled.promise.then(() => new Response(null, { headers }))
    const guest = guests.find((_, index) => path === `/guest-${index}.wasm`)
    return guest && new Response(guest.bytes, { headers })
  },
  names: process.argv.length > 2 ? process.argv.slice(2) : Object.keys(engines),
  async evaluate(page, { engine, url, inFreshBrowser }) {
    const wrong: string[] = []
    // Routing turns the browser's HTTP cache off, so the cases that need it get their own browser.
    for (const expected of cachedCases)
      wrong.push(...(await inFreshBrowser((fresh) => wrongIn(fresh, url, expected))))
    if (engine !== "webkit") wrong.push(...(await inFreshBrowser(wrongWithCopy)))
    await page.route(`**${DRIVER}`, (route) => {
      if (answers[0] !== Answer.DROP) return route.continue()
      answers.shift()
      requests++
      return route.abort("connectionreset")
    })
    for (const expected of cases) wrong.push(...(await wrongIn(page, url, expected)))
    wrong.push(...(await wrongInConsole(page)))
    if (wrong.length) throw new Error(wrong.join("\n"))
    return { cachedCases: cachedCases.length, cases: cases.length }
  },
})
