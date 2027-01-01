/**
 * Header values and the reason of an answer are bytes. The page has one letter for each, both ways, as `fetch` has in
 * browsers and as the headers of Node are.
 */
import { afterAll, afterEach, expect, test } from "bun:test"
import { routeTo } from "../../../kernel/preview/route.ts"
import { PreviewRouter } from "../../../preview/index.ts"
import type { PreviewHostExchange, PreviewHostOutput } from "../../../preview/preview-host.ts"
import { bytesOf, Place, until } from "./place.ts"
import { serverOf } from "./product.ts"
import { chooseForFile } from "../scene.ts"

await chooseForFile(afterAll)

const PORT = 3000
const ORIGIN = "https://preview.example.test"
const OK = bytesOf("HTTP/1.1 200 OK\r\nContent-Length: 5\r\n\r\nhello")
type Pairs = [string, string][]

const running: Place[] = []
const closing: (() => void)[] = []
afterEach(async () => {
  for (const close of closing.splice(0)) close()
  for (const { outside } of running.splice(0)) await outside.stop()
})

const latin1 = (letters: string): Uint8Array<ArrayBuffer> =>
  new Uint8Array(Buffer.from(letters, "latin1"))
const lettersOf = (bytes: Uint8Array): string => Buffer.from(bytes).toString("latin1")
/** The letters that the page has for a text in UTF-8. */
const utf8 = (text: string): string => lettersOf(bytesOf(text))

async function begun() {
  const place = await Place.open()
  running.push(place)
  const server = place.process().listen(PORT)
  const router = new PreviewRouter({ originForPort: () => ORIGIN })
  router.register(PORT, serverOf(routeTo(place.outside, server.listener)))
  const host = await router.bindHost({ port: PORT })
  closing.push(() => host.close())
  return { server, host }
}
type Begun = Awaited<ReturnType<typeof begun>>

/** The server reads one head, answers and closes. Gives the letters of what it read. */
async function serve({ server }: Begun, answer: Uint8Array<ArrayBuffer>): Promise<string> {
  const peer = await server.accept()
  let request = ""
  await until(() => {
    const got = peer.look()
    if (typeof got !== "number") request += lettersOf(got)
    return request.includes("\r\n\r\n")
  }, "the server has the whole head")
  peer.send(answer)
  peer.close()
  return request
}

/** What `fetch` of the host gives for `answer`, and what the server read. */
async function fetched(answer: Uint8Array<ArrayBuffer>, headers: Record<string, string> = {}) {
  const both = await begun()
  const { host } = both
  const asked = host.fetch(host.authorization, new Request(`${ORIGIN}/`, { headers }))
  const [response, request] = await Promise.all([asked, serve(both, answer)])
  const { status, statusText, headers: got } = response
  return { status, statusText, headers: got, body: await response.text(), request }
}

/** What a host hears that has read the browser's bytes, and what the server read if anything reached it. */
async function dispatched(headers: Pairs, answer?: Uint8Array<ArrayBuffer>) {
  const both = await begun()
  const outputs: PreviewHostOutput[] = []
  const exchange: PreviewHostExchange = {
    onmessage: null,
    postMessage(message) {
      outputs.push(message)
      if (message.type === "data") queueMicrotask(() => exchange.onmessage?.({ type: "pull" }))
    },
    close() {},
  }
  const { authorization } = both.host
  const url = `${ORIGIN}/`
  const over = both.host.dispatch(
    { type: "http", authorization, url, method: "GET", headers, body: null },
    exchange,
  )
  const request = answer ? await serve(both, answer) : ""
  await over
  return { request, outputs, head: outputs.find((one) => one.type === "head") }
}

const answerWith = (header: Uint8Array): Uint8Array<ArrayBuffer> =>
  new Uint8Array(
    Buffer.concat([
      bytesOf("HTTP/1.1 200 OK\r\nContent-Length: 5\r\n"),
      header,
      bytesOf("\r\n\r\nhello"),
    ]),
  )

test.each([
  ["in ASCII", latin1('X-Name: filename="file.txt"'), 'filename="file.txt"'],
  ["in Latin-1, as Node writes it", latin1('X-Name: filename="café.pdf"'), 'filename="café.pdf"'],
  // Its bytes include 84, which Windows-1252 has a letter above U+00FF for.
  [
    "in UTF-8, as Go writes it",
    bytesOf('X-Name: filename="файл.txt"'),
    utf8('filename="файл.txt"'),
  ],
])("a file name %s reaches the page with its bytes", async (_, header, value) => {
  const got = await fetched(answerWith(header))
  expect(got).toMatchObject({ status: 200, body: "hello" })
  expect(got.headers.get("x-name")).toBe(value)
})

test("every byte that a value may have arrives as it was sent, both ways", async () => {
  const letters = Array.from({ length: 256 }, (_, byte) => String.fromCharCode(byte))
  const value = `<${letters.filter((letter) => /[\t\x20-\x7e\x80-\xff]/.test(letter)).join("")}>`
  const got = await fetched(answerWith(latin1(`X-Name: ${value}`)), { "x-asked": value })
  expect(got.headers.get("x-name")).toBe(value)
  expect(got.request).toContain(`x-asked: ${value}\r\n`)
})

test("a reason in Latin-1 reaches the page, as Python's http.server writes it", async () => {
  const answer = latin1("HTTP/1.0 404 Nichts für dich\r\nContent-Length: 4\r\n\r\ngone")
  const { status, statusText, body } = await fetched(answer)
  expect({ status, statusText, body }).toEqual({
    status: 404,
    statusText: "Nichts für dich",
    body: "gone",
  })
})

test("a cookie keeps the bytes that the browser sent, and the one that the server sets its own", async () => {
  // Browsers write what a page gave to `document.cookie` in UTF-8.
  const cookie = utf8("city=Orléans; name=日本")
  const set = utf8("city=Москва")
  const { request, head, outputs } = await dispatched(
    [["cookie", cookie]],
    answerWith(latin1(`Set-Cookie: ${set}`)),
  )
  expect(request).toContain(`cookie: ${cookie}\r\n`)
  expect(head?.headers).toContainEqual(["set-cookie", set])
  expect(outputs.at(-1)?.type).toBe("end")
})

test("a letter that is no byte is refused, and never cut to a line end", async () => {
  // The low bytes of the first two are CR and LF.
  for (const value of ["a\u010d\u010ainjected: yes", "a\u560d\u560ainjected: yes", "日本"])
    for (const name of ["x-a", "cookie"]) {
      const { outputs } = await dispatched([[name, value]])
      expect(outputs.map(({ type }) => type)).toEqual(["error"])
    }
  const { request } = await dispatched([["x-a", "plain"]], OK)
  expect(request).toContain("x-a: plain\r\n")
})

test("a one-line server whose head has no carriage return is shown", async () => {
  for (const head of ["HTTP/1.1 200 OK\n\n", "HTTP/1.1 200 OK\r\n\n"])
    expect(await fetched(bytesOf(`${head}hello`))).toMatchObject({ status: 200, body: "hello" })
})
