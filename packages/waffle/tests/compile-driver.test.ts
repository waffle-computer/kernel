import { afterEach, expect, test } from "bun:test"
import { RuntimeFileError, RuntimeFileFailure } from "../core/control/runtime-file-error.js"
import { compileDriver } from "../interrupt/compile-driver.js"
import { pageCompanionSynthesizer } from "../interrupt/wafflify.js"
import { defaultSharedMemoryPlatform } from "../memory/platform.js"
import { SharedMemoryLedger } from "../memory/reservations.js"

const EMPTY_MODULE = new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0])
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

function synthesizerFor(url: URL) {
  const platform = defaultSharedMemoryPlatform
  const reservations = new SharedMemoryLedger(platform).openRuntime(platform)
  const reported: RuntimeFileError[] = []
  const report = (error: RuntimeFileError) => reported.push(error)
  const synthesizer = pageCompanionSynthesizer({ reservations, url, report })
  release = () => {
    synthesizer.dispose()
    reservations.dispose()
  }
  return { synthesizer, reported }
}

async function failure(url: URL): Promise<RuntimeFileError> {
  const error: unknown = await compileDriver(url).catch((error: unknown) => error)
  if (!(error instanceof RuntimeFileError)) throw new Error("Expected a file error", { cause: error })
  return error
}

test("a server error is requested once more", async () => {
  const unavailable = () => new Response(null, { status: 503 })
  const passes = serve(unavailable, () => wasm(EMPTY_MODULE))
  expect(await compileDriver(passes.url)).toBeInstanceOf(WebAssembly.Module)
  expect(passes.requests()).toBe(2)
  await server!.stop(true)

  const fails = serve(unavailable, unavailable, () => wasm(EMPTY_MODULE))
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
    expect(error.message).toBe(
      `Could not load ${url.href}: the server refused it (HTTP ${status})`,
    )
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
  held.resolve(wasm(EMPTY_MODULE))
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
