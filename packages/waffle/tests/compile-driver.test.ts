import { afterEach, expect, jest, mock, test } from "bun:test"
import { RuntimeFileError, RuntimeFileFailure } from "../core/control/runtime-file-error.js"
import { InterruptProfile } from "../core/interrupt-profile.js"
import { loadWafflify } from "../interrupt/wafflify-prepare.js"
import { loadWafflifyCompanion } from "../interrupt/wafflify.js"

const EMPTY_MODULE = new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0])
const companionDriver = new URL("../interrupt/wafflify.wasm", import.meta.url)
const driver = await Bun.file(companionDriver).bytes()
const wasm = (body: Uint8Array<ArrayBuffer>) =>
  new Response(body, { headers: { "Content-Type": "application/wasm" } })

let server: ReturnType<typeof Bun.serve> | undefined
let release: (() => void) | undefined
afterEach(async () => {
  jest.useRealTimers()
  mock.restore()
  release?.()
  release = undefined
  await server?.stop(true)
  server = undefined
})

const DRIVER_PATH = "/driver.wasm"

/** Serves `answers` to the requests for the driver in order, and counts them. */
function serve(...answers: (() => Response | Promise<Response>)[]) {
  let requests = 0
  const running = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: ({ url }) => {
      if (new URL(url).pathname !== DRIVER_PATH) return new Response(null, { status: 204 })
      return answers[requests++]?.() ?? new Response(null, { status: 410 })
    },
  })
  server = running
  return { url: new URL(DRIVER_PATH, running.url), requests: () => requests }
}

async function failure(url: URL): Promise<RuntimeFileError> {
  const error: unknown = await loadWafflifyCompanion(url).catch((error: unknown) => error)
  if (!(error instanceof RuntimeFileError))
    throw new Error("Expected a file error", { cause: error })
  return error
}

test("a server error is requested once more", async () => {
  const unavailable = () => new Response(null, { status: 503 })
  const passes = serve(unavailable, () => wasm(driver))
  expect(await loadWafflifyCompanion(passes.url)).toBeFunction()
  expect(passes.requests()).toBe(2)
  await server!.stop(true)

  const fails = serve(unavailable, unavailable, () => wasm(driver))
  const { reason, status, url } = await failure(fails.url)
  expect({ reason, status, url }).toEqual({
    reason: RuntimeFileFailure.REFUSED,
    status: 503,
    url: fails.url.href,
  })
  expect(fails.requests()).toBe(2)
})

for (const status of [403, 404, 410])
  test(`HTTP ${status} is requested once`, async () => {
    const { url, requests } = serve(() => new Response(null, { status }))
    const error = await failure(url)
    expect(error.reason).toBe(RuntimeFileFailure.REFUSED)
    expect(error.status).toBe(status)
    expect(error.message).toBe(`Could not load ${url.href}: the server refused it (HTTP ${status})`)
    expect(requests()).toBe(1)
  })

test("bytes that are not a module are requested once", async () => {
  const { url, requests } = serve(() => wasm(new Uint8Array([1, 2, 3, 4])))
  const error = await failure(url)
  expect(error.reason).toBe(RuntimeFileFailure.INVALID)
  expect(error.status).toBe(200)
  expect(error.cause).toBeInstanceOf(WebAssembly.CompileError)
  expect(requests()).toBe(1)
})

test("a driver build without a function its caller needs is invalid", async () => {
  const prepare = await loadWafflify(companionDriver)
  let error: unknown
  try {
    prepare(EMPTY_MODULE, InterruptProfile.Ordinary)
  } catch (thrown) {
    error = thrown
  }
  expect(error).toBeInstanceOf(RuntimeFileError)
  expect(error).toMatchObject({ reason: RuntimeFileFailure.INVALID, status: undefined })
})

test("a server that is gone and a file that is gone are unreachable, with the original error", async () => {
  const { url } = serve()
  await server!.stop(true)
  for (const gone of [url, new URL("./no-such-driver.wasm", import.meta.url)]) {
    const error = await failure(gone)
    expect(error.reason).toBe(RuntimeFileFailure.UNREACHABLE)
    expect(error.status).toBeUndefined()
    expect(error.cause).toBeInstanceOf(Error)
  }
})
