import { afterEach, expect, jest, mock, spyOn, test } from "bun:test"
import { RuntimeFileError, RuntimeFileFailure } from "../core/control/runtime-file-error.js"
import {
  COMPANION_DOWNLOAD_LIMIT_MS,
  COMPANION_PREPARE_DEADLINE_MS,
} from "../core/control/companion-transfer.js"
import { reportBrokerError } from "../browser/process-broker/threads/park.js"
import { InterruptProfile } from "../core/interrupt-profile.js"
import { compileDriver, DownloadTimeout, instantiateDriver } from "../interrupt/compile-driver.js"
import type { PendingWaitOptions } from "../interrupt/pending-work.js"
import { loadWafflify } from "../interrupt/wafflify-prepare.js"
import {
  loadWafflifyCompanion,
  pageCompanionSynthesizer,
  type CompanionDriverLoader,
  type PageCompanionSynthesizer,
  type StartTimer,
} from "../interrupt/wafflify.js"
import { defaultSharedMemoryPlatform, pages } from "../memory/platform.js"
import { SharedMemoryLedger } from "../memory/reservations.js"
import { WAFFLIFY_INITIAL_PAGES } from "../memory/wafflify-limits.js"
import { isStackExhaustion } from "../proc/intrinsics/core.js"
import { greedyDriver, recursiveStart } from "./fixtures/wrong-drivers.js"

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

function synthesizerFor(
  url: URL,
  loadCompanion?: CompanionDriverLoader,
  startDownloadLimit?: StartTimer,
) {
  const platform = defaultSharedMemoryPlatform
  const reservations = new SharedMemoryLedger(platform).openRuntime(platform)
  const reported: RuntimeFileError[] = []
  const report = (error: RuntimeFileError) => reported.push(error)
  const synthesizer = pageCompanionSynthesizer({
    reservations,
    url,
    report,
    loadCompanion,
    startDownloadLimit,
  })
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

/** Loads the real driver file, but every instantiation fails with `refusal`. */
function refusingLoader(refusal: unknown) {
  const seen = { loads: 0, uses: 0 }
  const refuse = (): never => {
    throw refusal
  }
  const load: CompanionDriverLoader = async (url = companionDriver) => {
    seen.loads++
    const file = await compileDriver(url)
    return (_source, maximum = pages(WAFFLIFY_INITIAL_PAGES)) => {
      seen.uses++
      const memory = new WebAssembly.Memory({ initial: WAFFLIFY_INITIAL_PAGES, maximum })
      instantiateDriver(file, memory, [], refuse)
      throw new Error("The instantiation did not fail")
    }
  }
  return { seen, load }
}

const synthesisError = (synthesizer: PageCompanionSynthesizer, options?: PendingWaitOptions) =>
  synthesizer.synthesize(EMPTY_MODULE, options).then(
    () => undefined,
    (error: unknown) => error,
  )

// Firefox throws a plain string.
for (const refusal of [new RangeError("Out of memory"), "out of memory"])
  test(`running out of memory keeps the driver and is not a file error: ${typeof refusal}`, async () => {
    const { seen, load } = refusingLoader(refusal)
    const { synthesizer, reported } = synthesizerFor(companionDriver, load)
    for (let fork = 0; fork < 2; fork++) expect(await synthesisError(synthesizer)).toBe(refusal)
    expect({ ...seen, reported }).toEqual({ loads: 1, uses: 2, reported: [] })
  })

test("a module that runs out of stack as it starts is not the driver", async () => {
  const { url, requests } = serve(
    () => wasm(recursiveStart),
    () => wasm(driver),
  )
  const { synthesizer, reported } = synthesizerFor(url)
  expect(await synthesisError(synthesizer)).toMatchObject({
    name: "RuntimeFileError",
    reason: RuntimeFileFailure.INVALID,
    status: 200,
  })
  expect(isStackExhaustion(reported[0]!.cause)).toBe(true)
  // The driver itself refuses the empty module.
  expect(await synthesisError(synthesizer)).toBeInstanceOf(WebAssembly.CompileError)
  expect(reported).toHaveLength(1)
  expect(requests()).toBe(2)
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

/** A download limit that passes when the test says so. */
function heldLimit() {
  const limits: { readonly ms: number; readonly expire: () => void; stopped: boolean }[] = []
  const start: StartTimer = (expire, ms) => {
    const limit = { ms, expire, stopped: false }
    limits.push(limit)
    return () => {
      limit.stopped = true
    }
  }
  return { limits, start }
}

/** Resolves once a `fetch` of this page has the headers of its response. */
function headersArrive(): Promise<void> {
  const arrived = Promise.withResolvers<void>()
  const { fetch: hostFetch } = globalThis
  const observed = async (...request: Parameters<typeof fetch>) => {
    const response = await hostFetch(...request)
    arrived.resolve()
    return response
  }
  spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(observed, { preconnect: hostFetch.preconnect }),
  )
  return arrived.promise
}

/** Serves an answer that stalls, then the driver. `stalled` resolves once all it sends is there. */
function serveStall(halfway: boolean) {
  const stalled = Promise.withResolvers<void>()
  const never = new Promise<never>(() => {})
  let sent = false
  const half = () =>
    new ReadableStream<Uint8Array>({
      pull(controller) {
        if (sent) {
          stalled.resolve()
          return never
        }
        sent = true
        controller.enqueue(driver.subarray(0, driver.byteLength / 2))
      },
    })
  const silent = () => {
    stalled.resolve()
    return never
  }
  const partial = () => new Response(half(), { headers: { "Content-Type": "application/wasm" } })
  const bypasses: (boolean | undefined)[] = []
  const loads: ReturnType<CompanionDriverLoader>[] = []
  const load: CompanionDriverLoader = (url, request) => {
    bypasses.push(request?.bypassCache)
    const loading = loadWafflifyCompanion(url, request)
    loads.push(loading)
    return loading
  }
  const { url, requests } = serve(halfway ? partial : silent, () => wasm(driver))
  const reached = halfway ? Promise.all([stalled.promise, headersArrive()]) : stalled.promise
  return { url, requests, bypasses, loads, load, stalled: reached }
}

test("the download limit is shorter than the deadline of the Worker that waits", () => {
  expect(COMPANION_DOWNLOAD_LIMIT_MS).toBeLessThan(COMPANION_PREPARE_DEADLINE_MS)
})

for (const { name, halfway, status } of [
  { name: "never answers", halfway: false, status: undefined },
  { name: "stops partway", halfway: true, status: 200 },
])
  test(`a server that ${name} fails its waiting forks once, and the next fork downloads again`, async () => {
    const { url, requests, bypasses, load, stalled } = serveStall(halfway)
    const { limits, start } = heldLimit()
    const { synthesizer, reported } = synthesizerFor(url, load, start)
    const forks = [1, 2].map(() => synthesisError(synthesizer))
    await stalled
    expect(reported).toEqual([])
    limits[0]!.expire()
    const errors = await Promise.all(forks)
    expect(reported).toHaveLength(1)
    expect(errors).toEqual([reported[0], reported[0]])
    expect(reported[0]).toMatchObject({ reason: RuntimeFileFailure.UNREACHABLE, status })
    expect(reported[0]!.cause).toBeInstanceOf(DownloadTimeout)

    // The driver itself refuses the empty module.
    expect(await synthesisError(synthesizer)).toBeInstanceOf(WebAssembly.CompileError)
    expect(bypasses).toEqual([false, true])
    expect(limits).toMatchObject([
      { ms: COMPANION_DOWNLOAD_LIMIT_MS, stopped: true },
      { ms: COMPANION_DOWNLOAD_LIMIT_MS, stopped: true },
    ])
    expect(reported).toHaveLength(1)
    expect(requests()).toBe(2)
  })

test("the automatic retry shares the limit of the first request", async () => {
  const retried = Promise.withResolvers<void>()
  const { url, requests } = serve(
    () => new Response(null, { status: 503 }),
    () => {
      retried.resolve()
      return new Promise<never>(() => {})
    },
    () => wasm(driver),
  )
  const { limits, start } = heldLimit()
  const { synthesizer, reported } = synthesizerFor(url, undefined, start)
  const fork = synthesisError(synthesizer)
  await retried.promise
  expect(limits).toHaveLength(1)
  limits[0]!.expire()
  expect(await fork).toMatchObject({ reason: RuntimeFileFailure.UNREACHABLE, status: undefined })
  expect(reported).toHaveLength(1)
  expect(requests()).toBe(2)
})

for (const { name, leave } of [
  { name: "is cancelled", leave: (cancel: AbortController) => cancel.abort() },
  {
    name: "runs out of its own time",
    leave: () => jest.advanceTimersByTime(COMPANION_PREPARE_DEADLINE_MS),
  },
])
  test(`a stalled download is not reported when its last fork ${name}`, async () => {
    jest.useFakeTimers()
    const { url, requests, bypasses, load, stalled } = serveStall(true)
    const { limits, start } = heldLimit()
    const { synthesizer, reported } = synthesizerFor(url, load, start)
    const cancel = new AbortController()
    const fork = synthesisError(synthesizer, {
      signal: cancel.signal,
      deadlineMs: COMPANION_PREPARE_DEADLINE_MS,
    })
    await stalled
    expect(limits).toMatchObject([{ stopped: false }])
    leave(cancel)
    expect(await fork).not.toBeInstanceOf(RuntimeFileError)

    // The driver itself refuses the empty module.
    expect(await synthesisError(synthesizer)).toBeInstanceOf(WebAssembly.CompileError)
    expect(reported).toEqual([])
    expect(bypasses).toEqual([false, false])
    expect(limits).toMatchObject([{ stopped: true }, { stopped: true }])
    expect(requests()).toBe(2)
  })

test("a limit that passes right after the last fork left reports nothing", async () => {
  const { url, loads, load, stalled } = serveStall(true)
  const { limits, start } = heldLimit()
  const { synthesizer, reported } = synthesizerFor(url, load, start)
  const cancels = [new AbortController(), new AbortController()]
  const forks = cancels.map(({ signal }) => synthesisError(synthesizer, { signal }))
  await stalled
  for (const cancel of cancels) cancel.abort()
  limits[0]!.expire()
  for (const error of await Promise.all(forks)) expect(error).not.toBeInstanceOf(RuntimeFileError)
  await Promise.allSettled(loads)
  expect(limits).toMatchObject([{ stopped: true }])
  expect(reported).toEqual([])
})

test("a stalled download is not reported when the runtime is disposed", async () => {
  const { url, loads, load, stalled } = serveStall(false)
  const { limits, start } = heldLimit()
  const { synthesizer, reported } = synthesizerFor(url, load, start)
  const fork = synthesisError(synthesizer)
  await stalled
  synthesizer.dispose()
  expect(await fork).not.toBeInstanceOf(RuntimeFileError)
  limits[0]!.expire()
  await Promise.allSettled(loads)
  expect(limits[0]!.stopped).toBe(true)
  expect(reported).toEqual([])
})

test("a fork that stays hears of the stalled download that another one left", async () => {
  const { url, requests, load, stalled } = serveStall(false)
  const { limits, start } = heldLimit()
  const { synthesizer, reported } = synthesizerFor(url, load, start)
  const cancel = new AbortController()
  const leaves = synthesisError(synthesizer, { signal: cancel.signal })
  const stays = synthesisError(synthesizer)
  await stalled
  cancel.abort()
  expect(await leaves).not.toBeInstanceOf(RuntimeFileError)
  limits[0]!.expire()
  expect(await stays).toBe(reported[0])
  expect(reported).toHaveLength(1)
  expect(requests()).toBe(1)
})

test("a fork that leaves before its download starts sends no request", async () => {
  const { url, requests } = serve(() => wasm(driver))
  const { limits, start } = heldLimit()
  const { synthesizer, reported } = synthesizerFor(url, undefined, start)
  const cancel = new AbortController()
  const fork = synthesisError(synthesizer, { signal: cancel.signal })
  cancel.abort()
  expect(await fork).not.toBeInstanceOf(RuntimeFileError)
  await fetch(new URL("/other", url))
  expect({ limits, reported, requests: requests() }).toEqual({
    limits: [],
    reported: [],
    requests: 0,
  })
})
