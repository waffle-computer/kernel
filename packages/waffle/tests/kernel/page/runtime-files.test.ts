/** Why one of the runtime's own files can't be used, as an app hears it. */
import { afterAll, expect, mock, spyOn, test } from "bun:test"
import { fetchBytes, fetchJson, loading, loadScript } from "../../../kernel/page/runtime-files.ts"
import { NotedClocks } from "./played.ts"

/** The whole slow file takes much longer than the limit. */
const STARTS = { startLimit: { limitMs: 200 } }
const PAUSE_MS = 60
const PIECES = 10
/** Requests that are still open. */
let open = 0

const ANSWERS: Readonly<Record<string, (request: Request) => Response | Promise<Response>>> = {
  "/right.json": () => Response.json({ is: "right" }),
  "/refused.json": () => Response.json({ is: "an error of the server" }, { status: 503 }),
  "/right.js": () =>
    new Response("", { headers: { "content-type": "text/javascript; charset=utf-8" } }),
  "/other.js": () => new Response("<!doctype html>", { headers: { "content-type": "text/html" } }),
  "/refused.js": () => new Response(null, { status: 503 }),
  "/gone.js": () => new Response(null, { status: 404 }),
  "/other.json": () => new Response("<!doctype html><p>Not found"),
  "/never.json": ({ signal }) =>
    new Promise((resolve) => {
      open++
      signal.addEventListener("abort", () => {
        open--
        resolve(new Response())
      })
    }),
  "/slow": () =>
    new Response(
      new ReadableStream({
        async start(out) {
          for (let i = 0; i < PIECES; i++) {
            await Bun.sleep(PAUSE_MS)
            out.enqueue(new Uint8Array([i]))
          }
          out.close()
        },
      }),
    ),
}
const server = Bun.serve({
  port: 0,
  fetch: (request) => ANSWERS[new URL(request.url).pathname]!(request),
})
afterAll(() => server.stop(true))

const urlOf = (path: string): string => new URL(path, server.url).href
const reasonOf = (work: Promise<unknown>): Promise<unknown> =>
  work.then(
    () => undefined,
    (error: unknown) => error,
  )

test("a file comes as bytes or as what its text says", async () => {
  expect(await fetchJson(urlOf("/right.json"))).toEqual({ is: "right" })
  expect(new TextDecoder().decode(await fetchBytes(urlOf("/right.json")))).toBe('{"is":"right"}')
})
test("a server that refuses is told apart from one that sends something else", async () => {
  const refused = urlOf("/refused.json")
  expect(await reasonOf(fetchJson(refused))).toMatchObject({
    name: "RuntimeFileError",
    url: refused,
    reason: "refused",
    status: 503,
  })
  const other = urlOf("/other.json")
  expect(await reasonOf(fetchJson(other))).toMatchObject({ url: other, reason: "invalid" })
})
test("a server that isn't there is worth another try", async () => {
  const gone = Bun.serve({ port: 0, fetch: () => new Response() })
  const url = new URL("/right.json", gone.url).href
  await gone.stop(true)
  expect(await reasonOf(fetchJson(url))).toMatchObject({ url, reason: "unreachable" })
})
const NOT_LOADED = new TypeError("error loading dynamically imported module")
/** `asked` is what the browser has asked for since. */
const load = (get: () => Promise<unknown>, by: string, asked: readonly string[] = []) =>
  loadScript(get, urlOf(by), {
    requestsTo: () => ({ urls: asked.map((path) => new URL(urlOf(path))), stop: () => {} }),
  })
test.each([
  ["it is gone", "/gone.js", "other-version", undefined],
  ["something else is there", "/other.js", "other-version", undefined],
  ["the server is in trouble", "/refused.js", "refused", 503],
])("a script that can't be loaded: %s", async (_, path, reason, status) => {
  const right = { name: "RuntimeFileError", url: urlOf(path), reason, status, cause: NOT_LOADED }
  // As the script that has asked for it, and as one of those that were asked for.
  for (const [by, asked] of [
    [path, []],
    ["/right.js", ["/right.js", path]],
  ] as const) {
    const get = mock(() => Promise.reject(NOT_LOADED))
    const error = await reasonOf(load(get, by, asked))
    expect(error).toMatchObject(right)
    expect(String(error).includes("Load the page again")).toBe(reason === "other-version")
    expect(get).toHaveBeenCalledTimes(1)
  }
})
test("a script with other contents than this page expects is another version", async () => {
  const cause = new SyntaxError("it doesn't provide an export named startMachine")
  const error = await reasonOf(load(() => Promise.reject(cause), "/right.js"))
  expect(error).toMatchObject({ url: urlOf("/right.js"), reason: "other-version", cause })
})
test("a script whose connection breaks is asked for once more, and then the page may try again", async () => {
  const get = mock(async () => "the script").mockRejectedValueOnce(NOT_LOADED)
  expect(await load(get, "/right.js", ["/right.js"])).toBe("the script")
  expect(get).toHaveBeenCalledTimes(2)
  const never = mock(() => Promise.reject(NOT_LOADED))
  const error = await reasonOf(load(never, "/right.js", ["/right.js"]))
  expect(error).toMatchObject({ reason: "unreachable", cause: NOT_LOADED })
  expect(never).toHaveBeenCalledTimes(2)
})
test("a script that can't be loaded without a network is worth another try", async () => {
  const gone = Bun.serve({ port: 0, fetch: () => new Response() })
  const by = new URL("/page.js", gone.url).href
  await gone.stop(true)
  const cause = new TypeError("error loading dynamically imported module")
  expect(await reasonOf(loadScript(() => Promise.reject(cause), by))).toMatchObject({
    url: by,
    reason: "unreachable",
    cause,
  })
})
test("whoever stops waiting gets their own reason", async () => {
  const waiting = new AbortController()
  const reason = new Error("the page has something better to do")
  const answer = reasonOf(fetchJson(urlOf("/never.json"), waiting.signal))
  waiting.abort(reason)
  expect(await answer).toBe(reason)
})

test("a start may take as long as it likes while pieces of a file come, and one that waits behind it too", async () => {
  const [slow, right] = await loading(async (load) => {
    const first = load(fetchBytes, urlOf("/slow"))
    return Promise.all([first, first.then(() => load(fetchJson, urlOf("/right.json")))])
  }, STARTS)
  expect(Array.from(slow)).toEqual(Array.from({ length: PIECES }, (_, i) => i))
  expect(right).toEqual({ is: "right" })
})
test("a start names a file that never comes, and nobody waits for it any more", async () => {
  const [right, never] = [urlOf("/right.json"), urlOf("/never.json")]
  const start = loading(
    (load) => Promise.all([load(fetchJson, right), load(fetchJson, never)]),
    STARTS,
  )
  expect(await reasonOf(start)).toMatchObject({ url: never, reason: "unreachable" })
  while (open > 0) await Bun.sleep(1)
})
test("what a start does with files that are there, such as compiling them, may take as long as it likes", async () => {
  const { limitMs } = STARTS.startLimit
  const start = loading(async (load) => {
    const right = await load(fetchJson, urlOf("/right.json"))
    await Bun.sleep(2 * limitMs)
    return right
  }, STARTS)
  expect(await start).toEqual({ is: "right" })
})
test("a start that is given up during something that nobody can stop, such as a hash, leaves no clock behind", async () => {
  const waiting = new AbortController()
  const reason = new Error("the page has something better to do")
  const [begun, held] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()]
  const clocks = new NotedClocks()
  const start = reasonOf(
    loading(
      async (load) => {
        await load(fetchJson, urlOf("/right.json"))
        begun.resolve()
        await held.promise
      },
      { signal: waiting.signal },
    ),
  )
  await begun.promise
  waiting.abort(reason)
  const said = await start
  const { made, left } = clocks
  clocks.end()
  held.resolve()
  expect(said).toBe(reason)
  expect(made).toBe(1)
  expect(left).toBe(0)
})
/** How many listeners somebody has added to this signal and not taken away. */
function listenersOf(signal: AbortSignal): () => number {
  const [adds, removes] = [spyOn(signal, "addEventListener"), spyOn(signal, "removeEventListener")]
  return () => adds.mock.calls.length - removes.mock.calls.length
}
test.each(["takes too long", "is given up"])(
  "an import that %s leaves nothing behind on this page, although nobody can stop it",
  async (how) => {
    const waiting = new AbortController()
    const reason = new Error("the page has something better to do")
    const listeners = listenersOf(waiting.signal)
    const held = Promise.withResolvers<void>()
    const stop = mock(() => {})
    const clocks = new NotedClocks()
    const isLate = how === "takes too long"
    const again = (): Promise<unknown> =>
      reasonOf(
        loadScript(() => held.promise, urlOf("/right.js"), {
          signal: waiting.signal,
          startLimit: { limitMs: isLate ? 40 : 60_000 },
          requestsTo: () => ({ urls: [], stop }),
        }),
      )
    const tries = isLate ? [await again(), await again()] : [again()]
    if (!isLate) waiting.abort(reason)
    const said = await Promise.all(tries)
    const { made, left } = clocks
    clocks.end()
    const seen = { made, left, listeners: listeners(), stops: stop.mock.calls.length }
    held.resolve()
    expect(seen).toEqual({ made: said.length, left: 0, listeners: 0, stops: said.length })
    if (isLate) expect(said).toMatchObject([{ reason: "unreachable" }, { reason: "unreachable" }])
    else expect(said).toEqual([reason])
  },
)
test("nothing is loaded for somebody who has given up before", async () => {
  const get = mock(async () => "the script")
  const reason = new Error("the page has something better to do")
  const signal = AbortSignal.abort(reason)
  expect(await reasonOf(loadScript(get, urlOf("/right.js"), { signal }))).toBe(reason)
  expect(get).toHaveBeenCalledTimes(0)
})
test("a start that is given up says why, and ends its requests", async () => {
  const waiting = new AbortController()
  const reason = new Error("the page has something better to do")
  const start = reasonOf(
    loading((load) => load(fetchJson, urlOf("/never.json")), { signal: waiting.signal }),
  )
  while (open === 0) await Bun.sleep(1)
  waiting.abort(reason)
  expect(await start).toBe(reason)
  while (open > 0) await Bun.sleep(1)
})
