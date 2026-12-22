import { isDeepStrictEqual } from "node:util"
import type { ConsoleMessage, Page } from "playwright"
import { EIO } from "../core/control/errno.js"
import { RuntimeFileFailure } from "../core/control/runtime-file-error.js"
import { buildFirstForkGuest } from "./fixtures/first-fork-guest.js"
import { FORKED_CHILD_STATUS, type FileFailure } from "./fixtures/first-fork-protocol.js"
import { greedyDriver } from "./fixtures/greedy-driver.js"
import { engines, runIsolatedPages } from "./isolated-page-runner.js"
import { runtimeHostRoutes } from "./runtime-host-sources.js"

// What the page and the guest see when the first fork's driver does not download, per engine.
const DRIVER = "/wafflify.wasm"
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
  UNAVAILABLE: "unavailable",
  MISSING: "missing",
  /** A host that answers every unknown path with its app page. */
  APP_PAGE: "app-page",
  /** WebAssembly, but not the driver. */
  OTHER_MODULE: "other-module",
  /** A driver that needs more memory than the runtime gives it. */
  GREEDY_DRIVER: "greedy-driver",
} as const
type Answer = (typeof Answer)[keyof typeof Answer]

interface Case {
  readonly name: string
  /** One per request the page is expected to make. */
  readonly answers: readonly Answer[]
  readonly batches: readonly (readonly number[])[]
  readonly codes: readonly number[]
  readonly failures: readonly Omit<FileFailure, "url">[]
}

const FORKED = FORKED_CHILD_STATUS
const { UNREACHABLE, REFUSED, INVALID } = RuntimeFileFailure
const missing = { reason: REFUSED, status: 404, hasCause: false }
const wrongPage = { reason: INVALID, status: 200, hasCause: true }
const wrongModule = { reason: INVALID, status: 200, hasCause: false }
const wrongDriver = { reason: INVALID, status: 200, hasCause: true }
const dropped = { reason: UNREACHABLE, status: undefined, hasCause: true }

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
]

const guests = await Promise.all([0, 1].map(buildFirstForkGuest))
const manifest = guests.map(({ receipt }) => receipt)
const driver = await Bun.file(new URL("../interrupt/wafflify.wasm", import.meta.url)).bytes()
/** What is left of the current case's answers, and the requests it made. */
let answers: Answer[] = []
let requests = 0

function start(planned: readonly Answer[]): void {
  answers = Array.from(planned)
  requests = 0
}

/** Half of the driver, and then the connection fails. */
function cutBody(): ReadableStream<Uint8Array> {
  let sent = false
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (sent) return controller.error(new Error("This test cuts the body short"))
      sent = true
      controller.enqueue(driver.subarray(0, driver.byteLength / 2))
    },
  })
}

function driverResponse(headers: Record<string, string>): Response {
  requests++
  const cacheable = { ...headers, ...CACHEABLE }
  const wasm = { headers: { ...cacheable, ...WASM_HEADERS } }
  switch (answers.shift()) {
    case Answer.FILE:
      return new Response(driver, wasm)
    case Answer.CUT:
      return new Response(cutBody(), wasm)
    case Answer.OTHER_MODULE:
      return new Response(EMPTY_MODULE, wasm)
    case Answer.GREEDY_DRIVER:
      return new Response(greedyDriver(driver), wasm)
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

const runForks = (page: Page, batches: Case["batches"], observe: boolean) =>
  page.evaluate(
    async ({ batches, observe }) => {
      const path = "/tests.js"
      const fixture: typeof import("./first-fork-download-browser.js") = await import(path)
      const receipts: never[] = await (await fetch("/guests.json")).json()
      const loaded = await Promise.all(
        receipts.map(async (receipt, index) => {
          const response = await fetch(`/guest-${index}.wasm`)
          return { bytes: new Uint8Array(await response.arrayBuffer()), receipt }
        }),
      )
      return fixture.runFirstForks(loaded, batches, observe)
    },
    { batches, observe },
  )

/** Runs one case, and describes what went wrong. */
async function wrongIn(page: Page, url: string, expected: Case): Promise<string[]> {
  const { name, batches, codes, failures } = expected
  start(expected.answers)
  const seen = { ...(await runForks(page, batches, true)), requests }
  const reported = failures.map((failure) => ({ url: new URL(DRIVER, url).href, ...failure }))
  const wanted = { codes, failures: reported, requests: expected.answers.length }
  return isDeepStrictEqual(seen, wanted) ? [] : [`${name}: ${JSON.stringify(seen)}`]
}

/** Without `onError` the console names the file. */
async function wrongInConsole(page: Page): Promise<string[]> {
  const logged: ConsoleMessage[] = []
  page.on("console", (message) => logged.push(message))
  start([Answer.MISSING])
  const { codes } = await runForks(page, [[0]], false)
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
  const { codes } = await runForks(page, [[0]], true)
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
