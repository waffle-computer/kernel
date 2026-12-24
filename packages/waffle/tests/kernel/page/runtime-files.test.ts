/** Why one of the runtime's own files can't be used, as an app hears it. */
import { afterAll, expect, test } from "bun:test"
import { fetchBytes, fetchJson } from "../../../kernel/page/runtime-files.ts"

const ANSWERS: Readonly<Record<string, () => Response | Promise<Response>>> = {
  "/right.json": () => Response.json({ is: "right" }),
  "/refused.json": () => Response.json({ is: "an error of the server" }, { status: 503 }),
  "/other.json": () => new Response("<!doctype html><p>Not found"),
  "/never.json": () => new Promise(() => {}),
}
const server = Bun.serve({
  port: 0,
  fetch: (request) => ANSWERS[new URL(request.url).pathname]!(),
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
test("whoever stops waiting gets their own reason", async () => {
  const waiting = new AbortController()
  const reason = new Error("the page has something better to do")
  const answer = reasonOf(fetchJson(urlOf("/never.json"), waiting.signal))
  waiting.abort(reason)
  expect(await answer).toBe(reason)
})
