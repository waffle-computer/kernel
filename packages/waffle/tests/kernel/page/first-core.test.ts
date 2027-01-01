/** The core in Rust that a page asks for before it has what uses it. All answers of the server are played. */
import { afterEach, beforeEach, expect, type Mock, spyOn, test } from "bun:test"
import {
  RuntimeFileError,
  RuntimeFileFailure as Failure,
} from "../../../core/control/runtime-file-error.ts"
import type { Life, StartMachine } from "../../../kernel/page/api/page.ts"
import { startWith } from "../../../kernel/page/api/start.ts"
import { BRIDGE_SECTION, BUILD_SECTION } from "../../../kernel/abi/module-shape.ts"
import { KERNEL_BUILD } from "../../../kernel/core/kernel-build.ts"
import { compileForLanes } from "../../../kernel/core/load.ts"
import { LANES_FILE } from "../../../kernel/core/source.ts"
import { coreIn, loadForLanes, System } from "../../../kernel/page/system.ts"
import { withSection } from "../../../scripts/kernel-module.ts"
import { fetchModule } from "../../../kernel/page/first-core.ts"
import { programRows } from "../../../kernel/page/program-rows.ts"
import { FirstFiles, loading } from "../../../kernel/page/runtime-files.ts"
import { sourcesOf } from "../../../kernel/page/sources.ts"
import { swapGlobalWorker, useGlobalWorkerRestore } from "../../helpers/test-worker.ts"
import { kernelOfAnotherBuild, oldKernel } from "./old-kernel.ts"
import { PlayedWorker } from "./played.ts"

const MANIFEST = "https://example.test/programs/manifest.json"
const DISK = "https://example.test/disk-worker.js"
const PROGRAM = "https://example.test/worker.js"
const ADDRESS = "https://example.test/kernel.wasm"
const LANES = "https://example.test/kernel-lanes.wasm"
const OWN_LANES = new URL(`../../../kernel/core/${LANES_FILE}`, import.meta.url)
/** A module with nothing in it. */
const MODULE = Uint8Array.of(0, 0x61, 0x73, 0x6d, 1, 0, 0, 0)
const NO_SCRIPT = "no script for the start"
const served = (): Response => new Response(MODULE)

interface Asked {
  readonly address: string
  readonly signal: AbortSignal | undefined
  readonly cache: RequestCache | undefined
  readonly answer: PromiseWithResolvers<Response>
}
const asked: Asked[] = []
const order: string[] = []
function workerAt(address: string): () => Worker {
  return () => {
    order.push(address)
    return new Worker(address)
  }
}
let coreAsked: PromiseWithResolvers<Asked>
let fetches: Mock<typeof fetch>
useGlobalWorkerRestore(afterEach)
beforeEach(() => {
  asked.length = 0
  order.length = 0
  coreAsked = Promise.withResolvers<Asked>()
  swapGlobalWorker(PlayedWorker)
  const played = (address: unknown, { signal, cache }: RequestInit = {}): Promise<Response> => {
    const answer = Promise.withResolvers<Response>()
    const request = { address: String(address), signal: signal ?? undefined, cache, answer }
    order.push(request.address)
    asked.push(request)
    if (request.address === ADDRESS) coreAsked.resolve(request)
    signal?.addEventListener("abort", () => answer.reject(signal.reason))
    return answer.promise
  }
  fetches = spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(played, { preconnect: () => {} }),
  )
})
afterEach(() => fetches.mockRestore())
const settled = (): Promise<void> => Bun.sleep(1)
const failureOf = async (promise: Promise<unknown>): Promise<unknown> =>
  promise.then(
    () => undefined,
    (error: unknown) => (error instanceof RuntimeFileError ? error.reason : error),
  )

/** As much of a life as the first files need. */
function lifeWith(
  core: () => string,
  signal = new AbortController().signal,
  manifest?: string,
): Life {
  const plan = { sources: { ...sourcesOf("/"), core, manifest }, volume: undefined }
  return { plan, signal, lockWaiting: new Promise(() => {}) } as unknown as Life
}
type Start = Parameters<typeof startWith>[0]
const starting = (get: Start, life: Life): ReturnType<StartMachine> =>
  startWith(get)({}, () => {}, life, undefined!)

test("the list goes before both Workers and the core on a saved volume", async () => {
  const scripts = Promise.withResolvers<Awaited<ReturnType<Start>>>()
  const life = lifeWith(() => ADDRESS, undefined, MANIFEST)
  const sources = { ...life.plan.sources, disk: workerAt(DISK), program: workerAt(PROGRAM) }
  const plan = { ...life.plan, sources, volume: "saved" }
  const start = starting(() => scripts.promise, { ...life, plan })
  const programs = [{ id: "dash", path: "/bin/dash", aliases: [] }]
  const startMachine: StartMachine = async (_options, _onError, { getManifest, getModule }) => {
    const rows = await loading((load) => programRows(load, MANIFEST, getManifest))
    expect(rows).toEqual(programs)
    expect(await (await getModule!(ADDRESS)).module).toBeInstanceOf(WebAssembly.Module)
    return undefined!
  }
  expect(order).toEqual([MANIFEST, DISK, PROGRAM])
  asked[0]!.answer.resolve(Response.json({ programs }))
  const core = await coreAsked.promise
  core.answer.resolve(served())
  scripts.resolve({ startMachine })
  await start
  expect(order).toEqual([MANIFEST, DISK, PROGRAM, ADDRESS])
})
test("leaving during the list cancels it and never starts the core download", async () => {
  const left = new AbortController()
  const life = lifeWith(() => ADDRESS, left.signal, MANIFEST)
  const start = starting(() => new Promise(() => {}), life)
  left.abort(new Error(NO_SCRIPT))
  await expect(start).rejects.toThrow(NO_SCRIPT)
  await settled()
  expect(asked.map(({ address }) => address)).toEqual([MANIFEST])
  expect(asked[0]!.signal?.aborted).toBe(true)
})
test("a page without a list still asks for the core before its scripts arrive", async () => {
  const scripts = Promise.withResolvers<Awaited<ReturnType<Start>>>()
  let module: WebAssembly.Module | undefined
  const startMachine: StartMachine = async (_options, _onError, { getModule }) => {
    module = await (await getModule!(ADDRESS)).module
    return undefined!
  }
  const start = starting(
    () => scripts.promise,
    lifeWith(() => ADDRESS),
  )
  expect(asked.map(({ address }) => address)).toEqual([ADDRESS])
  asked[0]!.answer.resolve(served())
  scripts.resolve({ startMachine })
  await start
  expect(module).toBeInstanceOf(WebAssembly.Module)
  expect(asked).toHaveLength(1)
})
/** A start that takes the wrong kernel would wait for its Workers for ever. */
const GIVEN_UP_MS = 5_000
/** A bridge whose memory would begin far behind its end. */
const FAR = Uint8Array.of(0xff, 0xff, ...MODULE)
const OURS = withSection(MODULE, BUILD_SECTION, new TextEncoder().encode(KERNEL_BUILD))
const withBridge = (bridge: Uint8Array<ArrayBuffer>): Response =>
  new Response(new Uint8Array(withSection(OURS, BRIDGE_SECTION, bridge)))
/** What a page asks for once a file was of no use. */
const FROM_SERVER: RequestCache = "reload"
async function bootFrom(reply: Response): Promise<unknown> {
  const sources = { ...sourcesOf(), core: () => ADDRESS }
  const signal = AbortSignal.timeout(GIVEN_UP_MS)
  const start = System.boot({ sources, core: coreIn(sources), signal })
  asked.at(-1)!.answer.resolve(reply)
  return start.catch((error: unknown) => error)
}
test.each([
  ["missing", () => new Response("", { status: 404 }), Failure.REFUSED],
  ["unrelated", served, Failure.OTHER_VERSION],
  [
    "of another build",
    async () => new Response(await kernelOfAnotherBuild()),
    Failure.OTHER_VERSION,
  ],
  ["for other tables", async () => new Response(await oldKernel()), Failure.OTHER_VERSION],
  ["without the place in its bridge", () => withBridge(Uint8Array.of(0)), Failure.OTHER_VERSION],
  ["with a place outside its bridge", () => withBridge(FAR), Failure.OTHER_VERSION],
] as const)("a kernel that is %s ends the start with its address", async (_, reply, reason) => {
  const failure = await bootFrom(await reply())
  expect(failure).toMatchObject({ name: "RuntimeFileError", url: ADDRESS, reason })
  expect(asked.map(({ address }) => address)).toEqual([ADDRESS])
  // The browser may have kept what came, also a refusal.
  void fetchModule(ADDRESS)
  expect(asked[1]!.cache).toBe(FROM_SERVER)
  asked[1]!.answer.resolve(served())
  await settled()
})
test("a file that is no module comes from the server the next time, and from the cache after that", async () => {
  const get = async (reply: Response): Promise<unknown> => {
    const file = fetchModule(ADDRESS)
    asked.at(-1)!.answer.resolve(reply)
    return failureOf((await file).module)
  }
  expect(await get(new Response("<!doctype html>"))).toBe(Failure.OTHER_VERSION)
  // Nothing came, so the cache may still have the old one.
  const offline = fetchModule(ADDRESS)
  asked.at(-1)!.answer.reject(new TypeError("offline"))
  expect(await failureOf(offline)).toBe(Failure.UNREACHABLE)
  expect(await get(served())).toBeUndefined()
  expect(await get(served())).toBeUndefined()
  expect(asked.map(({ cache }) => cache)).toEqual([undefined, FROM_SERVER, FROM_SERVER, undefined])
})
test("a page whose policy forbids WebAssembly says so, and asks no server for another file", async () => {
  const refused = (): never => {
    throw new WebAssembly.CompileError("Refused to compile, because of the policy")
  }
  const { Module } = WebAssembly
  const compile = spyOn(WebAssembly, "compile").mockImplementation(async () => refused())
  WebAssembly.Module = new Proxy(Module, { construct: refused })
  try {
    const failure = await bootFrom(served())
    expect(failure).toMatchObject({ name: "RuntimeFileError", reason: Failure.FORBIDDEN })
    expect(String(failure)).toContain("'wasm-unsafe-eval'")
    expect(String(failure)).not.toContain("Load the page again")
  } finally {
    compile.mockRestore()
    WebAssembly.Module = Module
  }
  void fetchModule(ADDRESS)
  expect(asked[1]!.cache).toBeUndefined()
  asked[1]!.answer.resolve(served())
  await settled()
})
test("a module for lanes has to be of this build too", async () => {
  const lanes = await WebAssembly.compile(await kernelOfAnotherBuild(LANES_FILE))
  await expect(compileForLanes(async () => lanes)).rejects.toBeInstanceOf(WebAssembly.LinkError)
})
test("a module for lanes of no use is asked for past the cache the next time, also when it comes after their script has failed", async () => {
  const came = Promise.withResolvers<WebAssembly.Module>()
  const core = coreIn({ core: () => ADDRESS, laneCore: () => LANES }, async (...request) => {
    const file = await fetchModule(...request)
    came.resolve(file.module)
    return file
  })
  const first = loadForLanes(core, () => Promise.reject(new TypeError(NO_SCRIPT)), {})
  const failure = first.catch((error: unknown) => error)
  await settled()
  const [held, script] = asked
  expect(held).toMatchObject({ address: LANES, cache: undefined })
  // The page asks why the script didn't come.
  script!.answer.resolve(new Response("", { status: 404 }))
  expect(await failure).toMatchObject({
    url: script!.address,
    reason: Failure.OTHER_VERSION,
    cause: { message: NO_SCRIPT },
  })
  held!.answer.resolve(new Response(await kernelOfAnotherBuild(LANES_FILE)))
  await came.promise
  await settled()
  const next = loadForLanes(core, async () => "the script", {})
  const again = asked.at(-1)!
  expect(again).toMatchObject({ address: LANES, cache: FROM_SERVER })
  again.answer.resolve(new Response(await Bun.file(OWN_LANES).bytes()))
  expect(await next).toEqual(["the script", expect.any(WebAssembly.Module)])
})
test("a start that fails, or that nobody waits for, stops the request", async () => {
  const failing = starting(
    async () => ({ startMachine: () => Promise.reject(new Error(NO_SCRIPT)) }),
    lifeWith(() => ADDRESS),
  )
  await expect(failing).rejects.toThrow(NO_SCRIPT)
  const left = new AbortController()
  const never = starting(
    () => new Promise(() => {}),
    lifeWith(() => ADDRESS, left.signal),
  )
  expect(asked.map(({ signal }) => signal?.aborted)).toEqual([true, false])
  left.abort(new Error("closed the window"))
  expect(asked[1]!.signal?.aborted).toBe(true)
  await expect(never).rejects.toThrow("closed the window")
})

test("one that fails before somebody wants it is asked for again, and that one says why", async () => {
  const get = new FirstFiles().begin(fetchModule, ADDRESS)
  asked[0]!.answer.reject(new TypeError("offline"))
  await settled()
  const failure = failureOf(get(ADDRESS))
  expect(asked).toHaveLength(2)
  asked[1]!.answer.resolve(new Response("", { status: 404 }))
  expect(await failure).toBe(Failure.REFUSED)
})
test("one that fails while somebody waits is not asked for twice", async () => {
  const get = new FirstFiles().begin(fetchModule, ADDRESS)
  const failure = failureOf(get(ADDRESS))
  asked[0]!.answer.reject(new TypeError("offline"))
  expect(await failure).toBe(Failure.UNREACHABLE)
  expect(asked).toHaveLength(1)
})
test("whoever waits hears of the pieces that come from then on, and can stop it", async () => {
  const get = new FirstFiles().begin(fetchModule, ADDRESS)
  let pieces = 0
  const over = new AbortController()
  const file = get(ADDRESS, over.signal, () => void pieces++)
  asked[0]!.answer.resolve(served())
  await (
    await file
  ).module
  expect(pieces).toBeGreaterThan(0)
  over.abort()
  expect(asked[0]!.signal?.aborted).toBe(true)
})
test("another file is no business of the first one, and a second start asks by itself", async () => {
  const get = new FirstFiles().begin(fetchModule, ADDRESS)
  void get(LANES)
  void get(ADDRESS)
  void get(ADDRESS)
  expect(asked.map(({ address }) => address)).toEqual([ADDRESS, LANES, ADDRESS])
})
test("something else in the place of the module says that the page is older than the server", async () => {
  const get = new FirstFiles().begin(fetchModule, ADDRESS)
  asked[0]!.answer.resolve(new Response("<!doctype html>"))
  await settled()
  const { module } = await get(ADDRESS)
  expect(await failureOf(module)).toBe(Failure.OTHER_VERSION)
})
