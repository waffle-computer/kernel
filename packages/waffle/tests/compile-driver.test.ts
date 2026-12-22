import { afterEach, expect, test } from "bun:test"
import { RuntimeFileError, RuntimeFileFailure } from "../core/control/runtime-file-error.js"
import { reportBrokerError } from "../browser/process-broker/threads/park.js"
import { InterruptProfile } from "../core/interrupt-profile.js"
import { loadWafflify } from "../interrupt/wafflify-prepare.js"
import {
  loadWafflifyCompanion,
  pageCompanionSynthesizer,
  type CompanionDriverLoader,
} from "../interrupt/wafflify.js"
import { defaultSharedMemoryPlatform } from "../memory/platform.js"
import { SharedMemoryLedger } from "../memory/reservations.js"
import { greedyDriver } from "./fixtures/greedy-driver.js"

const EMPTY_MODULE = new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0])
const companionDriver = new URL("../interrupt/wafflify.wasm", import.meta.url)
const driver = await Bun.file(companionDriver).bytes()
const wasm = (body: Uint8Array<ArrayBuffer>) =>
  new Response(body, { headers: { "Content-Type": "application/wasm" } })

let server: ReturnType<typeof Bun.serve> | undefined
let release: (() => void) | undefined
afterEach(async () => {
  release?.()
  release = undefined
  await server?.stop(true)
  server = undefined
})

/** Serves `answers` in order, and counts the requests. */
function serve(...answers: (() => Response | Promise<Response>)[]) {
  let requests = 0
  const running = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () => answers[requests++]?.() ?? new Response(null, { status: 410 }),
  })
  server = running
  return { url: new URL("/driver.wasm", running.url), requests: () => requests }
}

function synthesizerFor(url: URL, loadCompanion?: CompanionDriverLoader) {
  const platform = defaultSharedMemoryPlatform
  const reservations = new SharedMemoryLedger(platform).openRuntime(platform)
  const reported: RuntimeFileError[] = []
  const report = (error: RuntimeFileError) => reported.push(error)
  const synthesizer = pageCompanionSynthesizer({ reservations, url, report, loadCompanion })
  release = () => {
    synthesizer.dispose()
    reservations.dispose()
  }
  return { synthesizer, reported }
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

test("a module that is not the driver is invalid, and the next fork downloads again", async () => {
  const { url, requests } = serve(
    () => wasm(EMPTY_MODULE),
    () => wasm(EMPTY_MODULE),
    () => wasm(driver),
  )
  const { synthesizer, reported } = synthesizerFor(url)
  for (const wrong of [1, 2]) {
    const error: unknown = await synthesizer.synthesize(EMPTY_MODULE).catch((error) => error)
    expect(reported).toHaveLength(wrong)
    expect(error).toBe(reported.at(-1))
    expect(error).toMatchObject({ reason: RuntimeFileFailure.INVALID, status: 200 })
  }
  // The driver itself refuses the empty module, so it was kept and used.
  for (let use = 0; use < 2; use++)
    await expect(synthesizer.synthesize(EMPTY_MODULE)).rejects.toBeInstanceOf(
      WebAssembly.CompileError,
    )
  expect(reported).toHaveLength(2)
  expect(requests()).toBe(3)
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

test("a driver that needs more memory than it gets fails its waiting forks once, and the next fork downloads again", async () => {
  const held = Promise.withResolvers<Response>()
  const { url, requests } = serve(
    () => held.promise,
    () => wasm(driver),
  )
  const { synthesizer, reported } = synthesizerFor(url)
  const forks = Promise.allSettled([1, 2].map(() => synthesizer.synthesize(EMPTY_MODULE)))
  held.resolve(wasm(greedyDriver(driver)))
  for (const fork of await forks)
    expect(fork).toMatchObject({
      status: "rejected",
      reason: { name: "RuntimeFileError", reason: RuntimeFileFailure.INVALID, status: 200 },
    })
  expect(requests()).toBe(1)
  expect(reported).toHaveLength(1)
  expect(reported[0]!.cause).toBeInstanceOf(WebAssembly.LinkError)

  // The driver itself refuses the empty module.
  await expect(synthesizer.synthesize(EMPTY_MODULE)).rejects.toBeInstanceOf(
    WebAssembly.CompileError,
  )
  expect(requests()).toBe(2)
  expect(reported).toHaveLength(1)
})

test("running out of memory keeps the driver and is not a file error", async () => {
  const refusal = new RangeError("Out of memory")
  let loads = 0
  let uses = 0
  const { synthesizer, reported } = synthesizerFor(companionDriver, async () => {
    loads++
    return () => {
      uses++
      throw refusal
    }
  })
  for (let fork = 0; fork < 2; fork++)
    await expect(synthesizer.synthesize(EMPTY_MODULE)).rejects.toBe(refusal)
  expect({ loads, uses, reported }).toEqual({ loads: 1, uses: 2, reported: [] })
})

test("an error handler that rejects is contained", async () => {
  const unhandled: unknown[] = []
  const onUnhandled = (reason: unknown) => unhandled.push(reason)
  process.on("unhandledRejection", onUnhandled)
  try {
    const heard: unknown[] = []
    const failure = new Error("a file is missing")
    const onError = (error: unknown): unknown => {
      heard.push(error)
      return Promise.reject(new Error("report failed"))
    }
    reportBrokerError(onError, failure)
    await Bun.sleep(0)
    expect(heard).toEqual([failure])
    expect(unhandled).toEqual([])
  } finally {
    process.off("unhandledRejection", onUnhandled)
  }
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

test("a cancelled download is neither retried nor reported", async () => {
  const arrived = Promise.withResolvers<void>()
  const held = Promise.withResolvers<Response>()
  const { url, requests } = serve(() => {
    arrived.resolve()
    return held.promise
  })
  const { synthesizer, reported } = synthesizerFor(url)
  const cancel = new AbortController()
  const pending = synthesizer.synthesize(EMPTY_MODULE, { signal: cancel.signal })
  await arrived.promise
  cancel.abort()
  await expect(pending).rejects.toThrow("cancelled")
  held.resolve(wasm(driver))
  await expect(synthesizer.synthesize(EMPTY_MODULE)).rejects.toBeInstanceOf(RuntimeFileError)
  // Only the second download, which the server answered with 410, failed on its own.
  expect(reported.map(({ status }) => status)).toEqual([410])
  expect(requests()).toBe(2)
})

test("forks that wait for one download share its failure, and it is reported once", async () => {
  const held = Promise.withResolvers<Response>()
  const { url, requests } = serve(() => held.promise)
  const { synthesizer, reported } = synthesizerFor(url)
  const forks = Promise.allSettled([1, 2].map(() => synthesizer.synthesize(EMPTY_MODULE)))
  held.resolve(new Response(null, { status: 404 }))
  const errors = (await forks).map((fork) => fork.status === "rejected" && fork.reason)
  expect(requests()).toBe(1)
  expect(reported).toHaveLength(1)
  expect(errors).toEqual([reported[0], reported[0]])
})
