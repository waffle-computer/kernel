/** Why one of the runtime's own files can't be used, as an app hears it. */
import { afterAll, expect, mock, test } from "bun:test"
import { fetchBytes, fetchJson, loading, loadScript } from "../../../kernel/page/runtime-files.ts"

/** The whole slow file takes much longer than the limit. */
const STARTS = { startLimit: { limitMs: 200 } }
const PAUSE_MS = 60
const PIECES = 10
/** Requests that are still open. */
let open = 0

const ANSWERS: Readonly<Record<string, (request: Request) => Response | Promise<Response>>> = {
  "/right.json": () => Response.json({ is: "right" }),
  "/refused.json": () => Response.json({ is: "an error of the server" }, { status: 503 }),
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
test.each([
  ["has only that script", "/right.json", "other-version", undefined],
  ["has neither script", "/gone.js", "other-version", undefined],
  ["is in trouble", "/refused.json", "refused", 503],
])(
  "a script that can't be loaded: the server of the one that has asked %s",
  async (_, path, reason, status) => {
    const by = urlOf(path)
    const cause = new TypeError("error loading dynamically imported module")
    const error = await reasonOf(loadScript(() => Promise.reject(cause), by))
    expect(error).toMatchObject({ name: "RuntimeFileError", url: by, reason, status, cause })
    expect(String(error).includes("Load the page again")).toBe(reason === "other-version")
  },
)
test("a script whose connection breaks once is asked for again", async () => {
  const get = mock(async () => "the script").mockRejectedValueOnce(new TypeError("cut off"))
  expect(await loadScript(get, urlOf("/right.json"))).toBe("the script")
  expect(get).toHaveBeenCalledTimes(2)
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
