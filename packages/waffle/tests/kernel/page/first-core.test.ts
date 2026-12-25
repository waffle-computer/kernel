/** The core in Rust that a page asks for before it has what uses it. All answers of the server are played. */
import { afterEach, beforeEach, expect, type Mock, spyOn, test } from "bun:test"
import {
  RuntimeFileError,
  RuntimeFileFailure as Failure,
} from "../../../core/control/runtime-file-error.ts"
import type { Life, StartMachine } from "../../../kernel/page/api/page.ts"
import { startWith } from "../../../kernel/page/api/start.ts"
import { FirstCore } from "../../../kernel/page/first-core.ts"
import { sourcesOf } from "../../../kernel/page/sources.ts"
import { swapGlobalWorker, useGlobalWorkerRestore } from "../../helpers/test-worker.ts"
import { PlayedWorker } from "./played.ts"

const ADDRESS = "https://example.test/kernel.wasm"
/** A module with nothing in it. */
const MODULE = Uint8Array.of(0, 0x61, 0x73, 0x6d, 1, 0, 0, 0)
const NO_SCRIPT = "no script for the start"
const served = (): Response => new Response(MODULE)

interface Asked {
  readonly address: string
  readonly signal: AbortSignal | undefined
  readonly answer: PromiseWithResolvers<Response>
}
const asked: Asked[] = []
let fetches: Mock<typeof fetch>
useGlobalWorkerRestore(afterEach)
beforeEach(() => {
  asked.length = 0
  swapGlobalWorker(PlayedWorker)
  const played = (address: unknown, { signal }: RequestInit = {}): Promise<Response> => {
    const answer = Promise.withResolvers<Response>()
    asked.push({ address: String(address), signal: signal ?? undefined, answer })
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
function lifeWith(core: (() => string) | undefined, signal = new AbortController().signal): Life {
  const plan = { sources: { ...sourcesOf("/"), core }, volume: undefined }
  return { plan, signal, lockWaiting: new Promise(() => {}) } as unknown as Life
}
type Start = Parameters<typeof startWith>[0]
const starting = (get: Start, life: Life): ReturnType<StartMachine> =>
  startWith(get)({}, () => {}, life, undefined!)

test("the start asks for it before it has its scripts, and uses what came", async () => {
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
test("a page whose core is in TypeScript asks for nothing", async () => {
  await starting(async () => ({ startMachine: async () => undefined! }), lifeWith(undefined))
  expect(sourcesOf().core).toBeUndefined()
  expect(asked).toEqual([])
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
  const first = new FirstCore()
  first.begin(ADDRESS)
  asked[0]!.answer.reject(new TypeError("offline"))
  await settled()
  const failure = failureOf(first.get(ADDRESS))
  expect(asked).toHaveLength(2)
  asked[1]!.answer.resolve(new Response("", { status: 404 }))
  expect(await failure).toBe(Failure.REFUSED)
})
test("one that fails while somebody waits is not asked for twice", async () => {
  const first = new FirstCore()
  first.begin(ADDRESS)
  const failure = failureOf(first.get(ADDRESS))
  asked[0]!.answer.reject(new TypeError("offline"))
  expect(await failure).toBe(Failure.UNREACHABLE)
  expect(asked).toHaveLength(1)
})
test("whoever waits hears of the pieces that come from then on, and can stop it", async () => {
  const first = new FirstCore()
  first.begin(ADDRESS)
  let pieces = 0
  const over = new AbortController()
  const file = first.get(ADDRESS, over.signal, () => void pieces++)
  asked[0]!.answer.resolve(served())
  await (
    await file
  ).module
  expect(pieces).toBeGreaterThan(0)
  over.abort()
  expect(asked[0]!.signal?.aborted).toBe(true)
})
test("another file is no business of the first one, and a second start asks by itself", async () => {
  const first = new FirstCore()
  first.begin(ADDRESS)
  const other = "https://example.test/kernel-lanes.wasm"
  void first.get(other)
  void first.get(ADDRESS)
  void first.get(ADDRESS)
  expect(asked.map(({ address }) => address)).toEqual([ADDRESS, other, ADDRESS])
})
test("something else in the place of the module says that the page is older than the server", async () => {
  const first = new FirstCore()
  first.begin(ADDRESS)
  asked[0]!.answer.resolve(new Response("<!doctype html>"))
  await settled()
  const { module } = await first.get(ADDRESS)
  expect(await failureOf(module)).toBe(Failure.OTHER_VERSION)
})
