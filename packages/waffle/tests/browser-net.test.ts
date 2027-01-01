// Generic networking regressions moved with the transport, HTTP framing and handle services.
import { expect, test } from "bun:test"
import {
  isBodylessHttpResponse,
  ResponseParser,
  type ResponseHead,
  serializeRequest,
  serializeUpgrade,
} from "../browser/net/http1"

const encode = (s: string) => new TextEncoder().encode(s)
const decode = (b: Uint8Array) => new TextDecoder().decode(b)

function parse(chunks: string[], isHead = false) {
  const out = { head: null as ResponseHead | null, body: "", ended: false, error: "" }
  const parser = new ResponseParser(
    {
      head: (h) => (out.head = h),
      data: (c) => {
        out.body += decode(c)
      },
      end: () => (out.ended = true),
      error: (m) => (out.error = m),
    },
    isHead,
  )
  for (const c of chunks) parser.push(encode(c))
  return { out, parser }
}

test("response parser: content-length, split anywhere", () => {
  const raw =
    "HTTP/1.1 201 Created\r\nContent-Type: text/plain\r\nX-A: 1\r\nX-A: 2\r\nContent-Length: 5\r\n\r\nhello"
  for (let cut = 1; cut < raw.length; cut++) {
    const { out } = parse([raw.slice(0, cut), raw.slice(cut)])
    expect(out.head).toEqual({
      status: 201,
      statusText: "Created",
      headers: [
        ["content-type", "text/plain"],
        ["x-a", "1"],
        ["x-a", "2"],
        ["content-length", "5"],
      ],
    })
    expect(out.body).toBe("hello")
    expect(out.ended).toBe(true)
  }
})

test("response parser: chunked with trailers, 100 Continue, until-close, HEAD", () => {
  const chunked = parse([
    "HTTP/1.1 100 Continue\r\n\r\nHTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n5\r\nhel",
    "lo\r\n6;ext=1\r\n world\r\n0\r\nx-t: 1\r\n\r\n",
  ])
  expect(chunked.out.head?.status).toBe(200)
  expect(chunked.out.body).toBe("hello world")
  expect(chunked.out.ended).toBe(true)

  const close = parse(["HTTP/1.1 200 OK\r\n\r\nstream", "ing"])
  expect(close.out.ended).toBe(false)
  close.parser.end()
  expect(close.out.body).toBe("streaming")
  expect(close.out.ended).toBe(true)

  const head = parse(["HTTP/1.1 200 OK\r\nContent-Length: 99\r\n\r\n"], true)
  expect(head.out.ended).toBe(true)

  const broken = parse(["HTTP/1.1 200 OK\r\nContent-Length: 10\r\n\r\nabc"])
  broken.parser.end()
  expect(broken.out.error).toContain("mid-response")
})

test("request serialization sets host, length and connection: close", () => {
  const bytes = serializeRequest(
    {
      method: "POST",
      target: "/api?x=1",
      headers: [
        ["Content-Type", "text/plain"],
        ["X-Dup", "1"],
        ["X-Dup", "2"],
        ["Host", "evil"],
        ["Connection", "keep-alive"],
        ["Keep-Alive", "timeout=5"],
        ["Content-Length", "999"],
        ["Transfer-Encoding", "chunked"],
        ["Upgrade", "websocket"],
      ],
      body: encode("hi"),
    },
    "localhost:3000",
  )
  expect(decode(bytes)).toBe(
    "POST /api?x=1 HTTP/1.1\r\nhost: localhost:3000\r\nContent-Type: text/plain\r\nX-Dup: 1\r\nX-Dup: 2\r\ncontent-length: 2\r\nconnection: close\r\n\r\nhi",
  )
})

test("serializeRequest accepts valid origin-form, OPTIONS *, and IPv4/domain/IPv6 hosts", () => {
  const options = serializeRequest(
    { method: "OPTIONS", target: "*", headers: [], body: null },
    "Example.COM:80",
  )
  expect(decode(options)).toStartWith("OPTIONS * HTTP/1.1\r\nhost: Example.COM:80\r\n")

  for (const host of [
    "localhost",
    "localhost:3000",
    "127.0.0.1",
    "127.0.0.1:8080",
    "127.0.0.1:80",
    "preview.example.test",
    "preview.example.test:443",
    "[::1]",
    "[::1]:8080",
    "[::1]:80",
    "[2001:db8::1]",
  ]) {
    const raw = serializeRequest(
      {
        method: "GET",
        target: "/nested/path?a=1&b=2%203",
        headers: [["X-Byte", "ok\tval\u00e9"]],
        body: null,
      },
      host,
    )
    expect(decode(raw)).toStartWith(`GET /nested/path?a=1&b=2%203 HTTP/1.1\r\nhost: ${host}\r\n`)
  }
})

test("serializeRequest and serializeUpgrade reject malformed methods, targets, hosts, and headers", () => {
  const base = { method: "GET", target: "/", headers: [] as [string, string][], body: null }

  for (const method of ["", "GET ", "G T", "G/T", "GET\r\n", "GET\0", "GET\u0080"]) {
    expect(() => serializeRequest({ ...base, method }, "localhost:3000")).toThrow(TypeError)
    expect(() => serializeUpgrade({ ...base, method }, "localhost:3000")).toThrow(TypeError)
  }

  for (const [method, target] of [
    ["GET", ""],
    ["GET", "foo"],
    ["GET", "http://evil.test/"],
    ["GET", "*"],
    ["POST", "*"],
    ["options", "*"],
    ["GET", "/path#frag"],
    ["GET", "/a b"],
    ["GET", "/a HTTP/1.1\r\nHost: evil\r\n\r\n"],
    ["GET", "/a\r\n"],
    ["GET", "/a\0"],
    ["GET", "/a\x7f"],
    ["GET", "/caf\u00e9"],
  ] as const) {
    expect(() => serializeRequest({ ...base, method, target }, "localhost:3000")).toThrow(TypeError)
  }

  expect(() =>
    serializeUpgrade({ ...base, method: "OPTIONS", target: "*" }, "localhost:3000"),
  ).toThrow(TypeError)

  for (const host of [
    "",
    "evil.test\r\nX-Injected: 1",
    "evil.test\n",
    "evil.test\0",
    "evil.test ",
    " evil.test",
    "evil.test/path",
    "evil.test?q=1",
    "evil.test#frag",
    "user@evil.test",
    "evil.test\\path",
    "evil.test:0",
    "evil.test:65536",
    "evil.test:080",
    "evil.test:03000",
    "evil.test:",
    "127.1",
    "foo%61.test",
    "caf\u00e9.test",
  ]) {
    expect(() => serializeRequest(base, host)).toThrow(TypeError)
    expect(() => serializeUpgrade(base, host)).toThrow(TypeError)
  }

  for (const headers of [
    [["", "v"]],
    [["bad name", "v"]],
    [["X-Space ", "v"]],
    [["X-CR\r", "v"]],
    [["X-Test", "line\r\nInjected: 1"]],
    [["X-Test", "line\nInjected: 1"]],
    [["X-Test", "nul\0value"]],
    [["X-Test", "bell\x07value"]],
    [["X-Test", "del\x7fvalue"]],
    [["X-Test", "wide\u0100"]],
    // Invalid values hidden inside stripped hop-by-hop headers must still be rejected.
    [["Host", "evil\r\nX-Injected: 1"]],
    [["Connection", "keep-alive\0"]],
    [["Transfer-Encoding", "chunked\u0100"]],
  ] as [string, string][][]) {
    expect(() => serializeRequest({ ...base, headers }, "localhost:3000")).toThrow(TypeError)
    expect(() => serializeUpgrade({ ...base, headers }, "localhost:3000")).toThrow(TypeError)
  }
})

test("ResponseParser rejects NUL/CTL in statusText, keeps one letter for each byte, and completes close-delimited 205", () => {
  for (const badStatusText of ["OK\0", "OK\x07", "OK\x0b", "OK\x7f"]) {
    const { out } = parse([`HTTP/1.1 200 ${badStatusText}\r\nContent-Length: 0\r\n\r\n`])
    expect(out.head).toBeNull()
    expect(out.error).toContain("malformed status line")
  }

  const utf8 = parse(["HTTP/1.1 201 Créé\r\nX-Label: 日本語\r\nContent-Length: 0\r\n\r\n"])
  const lettersOf = (text: string) => Buffer.from(text).toString("latin1")
  expect(utf8.out.error).toBe("")
  expect(utf8.out.head).toEqual({
    status: 201,
    statusText: lettersOf("Créé"),
    headers: [
      ["x-label", lettersOf("日本語")],
      ["content-length", "0"],
    ],
  })
  expect(utf8.out.ended).toBe(true)

  // Close-delimited 205 (no Content-Length or Transfer-Encoding) completes immediately.
  const reset = parse(["HTTP/1.1 205 Reset Content\r\nX-Reset: 1\r\n\r\n"])
  expect(reset.out.error).toBe("")
  expect(reset.out.head?.status).toBe(205)
  expect(reset.out.ended).toBe(true)
  expect(reset.parser.done).toBe(true)

  expect(isBodylessHttpResponse("HEAD", 200)).toBe(true)
  expect(isBodylessHttpResponse("head", 200)).toBe(true)
  expect(isBodylessHttpResponse("GET", 204)).toBe(true)
  expect(isBodylessHttpResponse("GET", 205)).toBe(true)
  expect(isBodylessHttpResponse("GET", 304)).toBe(true)
  expect(isBodylessHttpResponse("GET", 200)).toBe(false)
})
