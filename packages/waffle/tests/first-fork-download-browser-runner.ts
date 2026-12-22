import { isDeepStrictEqual } from "node:util"
import type { ConsoleMessage, Page, Route } from "playwright"
import { EIO } from "../core/control/errno.js"
import { RuntimeFileFailure } from "../core/control/runtime-file-error.js"
import { buildFirstForkGuest } from "./fixtures/first-fork-guest.js"
import { FORKED_CHILD_STATUS, type FileFailure } from "./fixtures/first-fork-protocol.js"
import { engines, runIsolatedPages } from "./isolated-page-runner.js"
import { runtimeHostRoutes } from "./runtime-host-sources.js"

// What the page and the guest see when the first fork's driver does not download, per engine.
const DRIVER = "/wafflify.wasm"
const WASM_HEADERS = { "Content-Type": "application/wasm" }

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
    failures: [{ reason: INVALID, status: 200, hasCause: true }],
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

const guests = await Promise.all([0, 1].map(buildFirstForkGuest))
const manifest = guests.map(({ receipt }) => receipt)
const driver = await Bun.file(new URL("../interrupt/wafflify.wasm", import.meta.url)).bytes()
let cutNext = false

function driverResponse(headers: Record<string, string>): Response {
  const served = { ...headers, ...WASM_HEADERS }
  if (!cutNext) return new Response(driver, { headers: served })
  cutNext = false
  const half = driver.subarray(0, driver.byteLength / 2)
  let sent = false
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (sent) return controller.error(new Error("This test cuts the body short"))
      sent = true
      controller.enqueue(half)
    },
  })
  return new Response(body, { headers: served })
}

function answer(route: Route, kind: Answer): Promise<void> {
  switch (kind) {
    case Answer.DROP:
      return route.abort("connectionreset")
    case Answer.UNAVAILABLE:
      return route.fulfill({ status: 503 })
    case Answer.MISSING:
      return route.fulfill({ status: 404 })
    case Answer.APP_PAGE:
      return route.fulfill({ status: 200, contentType: "text/html", body: "<!doctype html>" })
    case Answer.CUT:
      cutNext = true
      return route.continue()
    case Answer.FILE:
      return route.continue()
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
  async evaluate(page, { url }) {
    const wrong: string[] = []
    let answers: Answer[] = []
    let requests = 0
    await page.route(`**${DRIVER}`, (route) => {
      requests++
      const next = answers.shift()
      if (next === undefined) return route.abort()
      return answer(route, next)
    })
    for (const { name, batches, codes, failures, answers: planned } of cases) {
      answers = Array.from(planned)
      requests = 0
      const report = await runForks(page, batches, true)
      const expected = failures.map((failure) => ({ url: new URL(DRIVER, url).href, ...failure }))
      const seen = { ...report, requests }
      if (!isDeepStrictEqual(seen, { codes, failures: expected, requests: planned.length }))
        wrong.push(`${name}: ${JSON.stringify(seen)}`)
    }
    // Without `onError` the console names the file.
    const logged: ConsoleMessage[] = []
    page.on("console", (message) => logged.push(message))
    answers = [Answer.MISSING]
    const { codes } = await runForks(page, [[0]], false)
    // Firefox puts only "Error" in the message's own text, so read what was logged.
    const args = logged.flatMap((message) => message.args())
    const errors = await Promise.all(args.map((arg) => arg.evaluate((value) => String(value))))
    const named = errors.some((text) => text.includes("RuntimeFileError") && text.includes(DRIVER))
    if (codes[0] !== EIO || !named)
      wrong.push(`the console names the file: ${JSON.stringify({ codes, errors })}`)
    if (wrong.length) throw new Error(wrong.join("\n"))
    return { cases: cases.length + 1 }
  },
})
