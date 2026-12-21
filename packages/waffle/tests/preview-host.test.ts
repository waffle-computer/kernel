import { expect, test } from "bun:test"
import {
  PreviewRouter,
  type PreviewHostDispatcher,
  type PreviewHostInput,
  type PreviewHostRelay,
  type PreviewRequestOptions,
  type PreviewServer,
  type PreviewSocketRequest,
} from "../preview/index"
import { NetHelper, NetNamespace, type ConnectionSink } from "../browser/net/helper"
import type { LoopbackSocket } from "../browser/net/namespace"
import { IpFamily } from "../browser/net/net-constants"
import { createRing } from "../browser/net/ring"
import type {
  PreviewHostExchange,
  PreviewHostOpen,
  PreviewHostOutput,
} from "../preview/preview-host"
import { connectRequestAdapter } from "./preview-host-reference"

const encoder = new TextEncoder()
const decoder = new TextDecoder()
const origin = "https://preview.example.test"

function socketRequest(url = origin, headers: [string, string][] = []): PreviewSocketRequest {
  return { url, method: "GET", headers }
}

function fixture(reply?: string) {
  const origins = new Map([
    [3137, origin],
    [3138, "https://second.example.test"],
  ])
  const router = new PreviewRouter({
    originForPort: (port) => origins.get(port) ?? "",
  })
  let received = ""
  let opened = 0
  let stopped = 0
  let peer: ConnectionSink | undefined
  const connect: PreviewServer["connect"] = (port, sink) => {
    expect(port).toBe(3137)
    opened++
    peer = sink
    let closed = false
    return {
      write(bytes) {
        received += decoder.decode(bytes)
        if (reply !== undefined) void sink.data(encoder.encode(reply))
      },
      close() {
        if (closed) return
        closed = true
        stopped++
        sink.end()
      },
    }
  }
  const server: PreviewServer = {
    request: connectRequestAdapter(connect),
    connect,
  }
  router.register(3137, server)
  return {
    router,
    origins,
    server,
    get received() {
      return received
    },
    get opened() {
      return opened
    },
    get stopped() {
      return stopped
    },
    get peer() {
      return peer
    },
  }
}

test("root URL requires a live relay and rejects origin escapes without a prefix fallback", async () => {
  const f = fixture()
  expect(() => f.router.url(3137)).toThrow("No authenticated preview host")
  const host = await f.router.bindHost({ port: 3137 })
  try {
    expect(f.router.url(3137, "/nested?value=a%2Bb#section")).toBe(
      `${origin}/nested?value=a%2Bb#section`,
    )
    for (const path of ["//foreign.test/", "https://foreign.test/", "/\\foreign.test/", "relative"])
      expect(() => f.router.url(3137, path)).toThrow()
    expect(() => f.router.url(8123)).toThrow()
  } finally {
    host.close()
  }
  expect(() => f.router.url(3137)).toThrow()
})

test("host relay preserves HTTP method, public authority, headers, body, query, and redirect", async () => {
  const f = fixture(
    "HTTP/1.1 307 Temporary Redirect\r\nLocation: /nested?q=2#section\r\nContent-Length: 2\r\nX-App: yes\r\n\r\nok",
  )
  const options = { port: 3137 }
  const host = await f.router.bindHost(options)
  options.port = 9999
  try {
    const response = await host.fetch(
      JSON.parse(JSON.stringify(host.authorization)),
      new Request(`${origin}/submit?q=a%2Bb`, {
        method: "POST",
        headers: { "x-input": "yes", origin },
        body: "hello",
      }),
    )
    expect(response.status).toBe(307)
    expect(response.headers.get("location")).toBe("/nested?q=2#section")
    expect(response.headers.get("x-app")).toBe("yes")
    expect(response.headers.get("content-length")).toBeNull()
    expect(await response.text()).toBe("ok")
    expect(f.received).toStartWith(
      "POST /submit?q=a%2Bb HTTP/1.1\r\nhost: preview.example.test\r\n",
    )
    expect(f.received).toContain("origin: https://preview.example.test\r\n")
    expect(f.received).toContain("x-input: yes\r\n")
    expect(f.received).toEndWith("\r\n\r\nhello")
    expect(f.stopped).toBe(1)
  } finally {
    host.close()
  }
})

test("owner, virtual port, capability, and exact HTTP/socket origin are checked before opening", async () => {
  const f = fixture()
  const foreign = fixture()
  const host = await f.router.bindHost({ port: 3137 })
  const other = await foreign.router.bindHost({ port: 3137 })
  const sink: ConnectionSink = { data() {}, end() {}, error() {} }
  try {
    for (const grant of [
      null,
      {},
      other.authorization,
      { ...host.authorization, owner: "wrong" },
      { ...host.authorization, port: 9999 },
      { ...host.authorization, origin: "https://foreign.test" },
      { ...host.authorization, capability: "wrong" },
    ]) {
      await expect(host.fetch(grant, new Request(origin))).rejects.toThrow("Unauthorized")
      expect(() => host.connect(grant, socketRequest(), sink)).toThrow("Unauthorized")
    }
    for (const url of [
      "https://foreign.test/",
      "https://preview.example.test:9443/",
      "http://preview.example.test/",
      "https://user@preview.example.test/",
      "ws://preview.example.test/",
    ]) {
      expect(() => host.connect(host.authorization, socketRequest(url), sink)).toThrow(
        "bound origin",
      )
    }
    expect(f.opened).toBe(0)
  } finally {
    host.close()
    other.close()
  }
})

test("duplex connections retain upgrade bytes and are revoked with their binding", async () => {
  const f = fixture()
  const lifetime = new AbortController()
  const host = await f.router.bindHost({ port: 3137, signal: lifetime.signal })
  const chunks: string[] = []
  const failures: string[] = []
  const connection = host.connect(
    host.authorization,
    socketRequest("wss://preview.example.test/hmr?token=abc", [
      ["Host", "preview.example.test"],
      ["Origin", origin],
      ["Connection", "Upgrade"],
      ["Upgrade", "websocket"],
    ]),
    {
      data: (bytes) => {
        chunks.push(decoder.decode(bytes))
      },
      end() {},
      error: (message) => {
        failures.push(message)
      },
    },
  )
  const upgrade =
    "GET /hmr?token=abc HTTP/1.1\r\nHost: localhost:3137\r\nOrigin: http://localhost:3137\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n"
  await f.peer?.data(encoder.encode("HTTP/1.1 101 Switching Protocols\r\n\r\nframe"))
  expect(f.received).toBe(upgrade)
  expect(chunks).toEqual(["HTTP/1.1 101 Switching Protocols\r\n\r\nframe"])
  lifetime.abort()
  expect(host.closed).toBe(true)
  expect(f.stopped).toBe(1)
  expect(failures).toEqual(["Preview host relay closed"])
  connection?.write(encoder.encode("late"))
  expect(f.received).toBe(upgrade)
  expect(() =>
    host.connect(host.authorization, socketRequest(), { data() {}, end() {}, error() {} }),
  ).toThrow("closed")
})

test("response streams deliver early chunks and cancellation closes the real connection", async () => {
  const f = fixture()
  const host = await f.router.bindHost({ port: 3137 })
  try {
    const pending = host.fetch(host.authorization, new Request(origin))
    void f.peer?.data(
      encoder.encode("HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n3\r\none\r\n"),
    )
    const response = await pending
    const reader = response.body!.getReader()
    expect(decoder.decode((await reader.read()).value)).toBe("one")
    await reader.cancel()
    expect(f.stopped).toBe(1)
  } finally {
    host.close()
  }
})

test("abort, rebind, and unregister revoke outstanding HTTP and old grants", async () => {
  const f = fixture()
  const host = await f.router.bindHost({ port: 3137 })
  const requestLifetime = new AbortController()
  const pending = host.fetch(
    host.authorization,
    new Request(origin, { signal: requestLifetime.signal }),
  )
  requestLifetime.abort()
  await expect(pending).rejects.toThrow("aborted")
  expect(f.stopped).toBe(1)
  const replacement = await f.router.bindHost({ port: 3137 })
  expect(host.closed).toBe(true)
  await expect(host.fetch(host.authorization, new Request(origin))).rejects.toThrow("closed")
  f.router.unregister(3137, f.server)
  expect(replacement.closed).toBe(true)
  expect(() => f.router.url(3137)).toThrow()
})

test("root host setup rejects non-root origins, invalid ports, missing servers and dead lifetimes", async () => {
  const f = fixture()
  for (const bad of [
    "https://preview.example.test/path",
    `${origin}/?port=3137`,
    `${origin}/#owner`,
    "file:///",
    "https://user:secret@preview.example.test",
  ]) {
    f.origins.set(3137, bad)
    await expect(f.router.bindHost({ port: 3137 })).rejects.toThrow("root origin")
  }
  f.origins.set(3137, origin)
  await expect(f.router.bindHost({ port: 65536 })).rejects.toThrow()
  const lifetime = new AbortController()
  lifetime.abort()
  await expect(f.router.bindHost({ port: 3137, signal: lifetime.signal })).rejects.toThrow()
})

test("two virtual ports have distinct root origins and cannot reuse each other's grants", async () => {
  const f = fixture()
  let secondPort = 0
  f.router.register(3138, {
    request: f.server.request,
    connect(port, sink) {
      secondPort = port
      sink.end()
      return { write() {}, close() {} }
    },
  })
  const one = await f.router.bindHost({ port: 3137 })
  const two = await f.router.bindHost({ port: 3138 })
  try {
    expect(f.router.url(3137)).toBe(`${origin}/`)
    expect(f.router.url(3138)).toBe("https://second.example.test/")
    const sink: ConnectionSink = { data() {}, end() {}, error() {} }
    expect(() =>
      two.connect(one.authorization, socketRequest("https://second.example.test/"), sink),
    ).toThrow("Unauthorized")
    two.connect(two.authorization, socketRequest("https://second.example.test/"), sink)
    expect(secondPort).toBe(3138)
    f.origins.set(3138, origin)
    await expect(f.router.bindHost({ port: 3138 })).rejects.toThrow("already bound")
    expect(two.closed).toBe(false)
  } finally {
    one.close()
    two.close()
  }
})

test("wire HTTP exchanges transfer bytes, wait for pulls, and reject foreign grants", async () => {
  const f = fixture("HTTP/1.1 200 OK\r\nContent-Length: 3\r\n\r\nyes")
  const host = await f.router.bindHost({ port: 3137 })
  const messages: import("../preview/preview-host").PreviewHostOutput[] = []
  let notify = () => {}
  const data = new Promise<void>((resolve) => {
    notify = resolve
  })
  const exchange: import("../preview/preview-host").PreviewHostExchange = {
    onmessage: null,
    postMessage(message, transfer) {
      messages.push(structuredClone(message, { transfer }))
      if (message.type === "data") notify()
    },
    close() {},
  }
  try {
    const open = {
      type: "http",
      authorization: host.authorization,
      url: origin + "/?value=wire",
      method: "GET",
      headers: [],
      body: null,
    } satisfies import("../preview/preview-host").PreviewHostOpen
    let done = false
    const completed = host.dispatch(open, exchange).then(() => {
      done = true
    })
    await data
    expect(done).toBe(false)
    expect(messages.map((message) => message.type)).toEqual(["accepted", "head", "data"])
    exchange.onmessage?.({ type: "pull" })
    await completed
    expect(messages.at(-1)?.type).toBe("end")
    const body = messages.find((message) => message.type === "data")
    expect(body?.type === "data" && decoder.decode(body.chunk)).toBe("yes")
    messages.length = 0
    await host.dispatch(
      { ...open, authorization: { ...host.authorization, owner: "foreign" } },
      exchange,
    )
    expect(messages[0]?.type).toBe("error")
    expect(f.opened).toBe(1)
  } finally {
    host.close()
  }
})

test("revocation interrupts a wire response waiting for an HTTP body pull", async () => {
  const f = fixture("HTTP/1.1 200 OK\r\nContent-Length: 3\r\n\r\nyes")
  const host = await f.router.bindHost({ port: 3137 })
  let notify = () => {}
  const data = new Promise<void>((resolve) => {
    notify = resolve
  })
  const messages: string[] = []
  const exchange: import("../preview/preview-host").PreviewHostExchange = {
    onmessage: null,
    close() {},
    postMessage(message) {
      messages.push(message.type)
      if (message.type === "data") notify()
    },
  }
  const completed = host.dispatch(
    {
      type: "http",
      authorization: host.authorization,
      url: origin,
      method: "GET",
      headers: [],
      body: null,
    },
    exchange,
  )
  await data
  host.close()
  await completed
  expect(messages.at(-1)).toBe("error")
  expect(exchange.onmessage).toBeNull()
})

test("wire socket acceptance precedes synchronous bytes and end", async () => {
  const f = fixture()
  f.router.register(3137, {
    request: f.server.request,
    connect(_port, sink) {
      void sink.data(encoder.encode("upgrade"))
      sink.end()
      return { write() {}, close() {} }
    },
  })
  const host = await f.router.bindHost({ port: 3137 })
  const messages: string[] = []
  try {
    await host.dispatch(
      { type: "socket", authorization: host.authorization, ...socketRequest(origin + "/hmr") },
      {
        onmessage: null,
        close() {},
        postMessage(message) {
          messages.push(message.type)
        },
      },
    )
    expect(messages).toEqual(["accepted", "data", "end"])
  } finally {
    host.close()
  }
})

test("revocation after a pending body read resolves cannot strand an exchange awaiting credit", async () => {
  const f = fixture()
  const host = await f.router.bindHost({ port: 3137 })
  let notify = () => {}
  const head = new Promise<void>((resolve) => {
    notify = resolve
  })
  const messages: string[] = []
  const completed = host.dispatch(
    {
      type: "http",
      authorization: host.authorization,
      url: origin,
      method: "GET",
      headers: [],
      body: null,
    },
    {
      onmessage: null,
      close() {},
      postMessage(message) {
        messages.push(message.type)
        if (message.type === "head") notify()
      },
    },
  )
  void f.peer?.data(encoder.encode("HTTP/1.1 200 OK\r\nContent-Length: 3\r\n\r\n"))
  await head
  void f.peer?.data(encoder.encode("yes"))
  host.close()
  await completed
  expect(messages).toEqual(["accepted", "head", "error"])
})

// How long a test waits for an exchange that should close before calling it hung.
const HANG_MS = 10_000

test("a server reset while the consumer holds body credit ends the exchange with its error", async () => {
  const f = fixture()
  let timer: ReturnType<typeof setTimeout> | undefined
  const host = await f.router.bindHost({ port: 3137 })
  let notify = () => {}
  const data = new Promise<void>((resolve) => {
    notify = resolve
  })
  const messages: unknown[] = []
  const exchange: import("../preview/preview-host").PreviewHostExchange = {
    onmessage: null,
    close() {},
    postMessage(message) {
      messages.push(message.type === "error" ? message : message.type)
      if (message.type === "data") notify()
    },
  }
  try {
    const completed = host.dispatch(
      {
        type: "http",
        authorization: host.authorization,
        url: origin,
        method: "GET",
        headers: [],
        body: null,
      },
      exchange,
    )
    void f.peer?.data(encoder.encode("HTTP/1.1 200 OK\r\nContent-Length: 5\r\n\r\nye"))
    // The consumer never pulls again: the relay waits for credit when the server resets.
    await data
    f.peer?.error("the server reset the connection")
    const hang = new Promise<string>((resolve) => {
      timer = setTimeout(() => resolve("hang"), HANG_MS)
    })
    expect(await Promise.race([completed.then(() => "closed"), hang])).toBe("closed")
    expect(messages).toEqual([
      "accepted",
      "head",
      "data",
      { type: "error", message: "the server reset the connection" },
    ])
    expect(exchange.onmessage).toBeNull()
  } finally {
    clearTimeout(timer)
    host.close()
  }
})

for (const protocol of ["http:", "https:"]) {
  test(`${protocol} relay fetch rejects a matching-origin blob before connecting`, async () => {
    const f = fixture("HTTP/1.1 200 OK\r\nContent-Length: 0\r\n\r\n")
    const boundOrigin = `${protocol}//preview.example.test`
    f.origins.set(3137, boundOrigin)
    const host = await f.router.bindHost({ port: 3137 })
    try {
      await expect(
        host.fetch(host.authorization, new Request(`blob:${boundOrigin}/another`)),
      ).rejects.toThrow("protocol")
      expect(f.opened).toBe(0)
      expect(f.received).toBe("")
    } finally {
      host.close()
    }
  })

  test(`${protocol} relay socket rejects a matching-origin blob before connecting`, async () => {
    const f = fixture()
    const boundOrigin = `${protocol}//preview.example.test`
    f.origins.set(3137, boundOrigin)
    const host = await f.router.bindHost({ port: 3137 })
    try {
      expect(() =>
        host.connect(host.authorization, socketRequest(`blob:${boundOrigin}/another`), {
          data() {},
          end() {},
          error() {},
        }),
      ).toThrow("protocol")
      expect(f.opened).toBe(0)
      expect(f.received).toBe("")
    } finally {
      host.close()
    }
  })

  test(`${protocol} relay preserves HTTP and corresponding WebSocket URLs`, async () => {
    const f = fixture("HTTP/1.1 200 OK\r\nContent-Length: 0\r\n\r\n")
    const boundOrigin = `${protocol}//preview.example.test`
    f.origins.set(3137, boundOrigin)
    const host = await f.router.bindHost({ port: 3137 })
    try {
      const response = await host.fetch(host.authorization, new Request(`${boundOrigin}/route?q=1`))
      expect(response.status).toBe(200)
      expect(f.received).toStartWith("GET /route?q=1 HTTP/1.1\r\nhost: preview.example.test\r\n")
      const socketURL = boundOrigin.replace(/^http/, "ws") + "/hmr?q=2"
      const connection = host.connect(host.authorization, socketRequest(socketURL), {
        data() {},
        end() {},
        error() {},
      })
      expect(connection).not.toBeNull()
      connection?.close()
      expect(f.opened).toBe(2)
    } finally {
      host.close()
    }
  })
}

async function wireHTTP(
  host: Awaited<ReturnType<PreviewRouter["bindHost"]>>,
  headers: [string, string][],
) {
  const messages: import("../preview/preview-host").PreviewHostOutput[] = []
  const exchange: import("../preview/preview-host").PreviewHostExchange = {
    onmessage: null,
    close() {},
    postMessage(message) {
      messages.push(message)
      if (message.type === "data") exchange.onmessage?.({ type: "pull" })
    },
  }
  await host.dispatch(
    {
      type: "http",
      authorization: host.authorization,
      url: origin + "/headers",
      method: "POST",
      headers,
      body: new ArrayBuffer(0),
    },
    exchange,
  )
  return messages
}

test("W10 authenticated wire headers preserve Origin, Cookie, duplicates and repeated native Set-Cookie", async () => {
  const f = fixture(
    "HTTP/1.1 201 Created\r\nSet-Cookie: first=1; Path=/\r\nSet-Cookie: second=2; Path=/\r\nX-Repeat: a\r\nX-Repeat: b\r\nContent-Length: 2\r\n\r\nok",
  )
  const host = await f.router.bindHost({ port: 3137 })
  try {
    const messages = await wireHTTP(host, [
      ["Origin", origin],
      ["Cookie", "fixture=1"],
      ["X-Repeat", "a"],
      ["X-Repeat", "b"],
      ["Host", "foreign.test"],
      ["Content-Length", "999"],
    ])
    expect(f.received.includes(`Origin: ${origin}\r\n`)).toBe(true)
    expect(f.received.includes("Cookie: fixture=1\r\n")).toBe(true)
    expect(f.received.includes("X-Repeat: a\r\nX-Repeat: b\r\n")).toBe(true)
    expect(f.received.includes("host: preview.example.test\r\n")).toBe(true)
    expect(f.received.includes("content-length: 0\r\n")).toBe(true)
    const head = messages.find((message) => message.type === "head")
    expect(head?.status).toBe(201)
    const cookies = head?.headers.filter(([name]) => name.toLowerCase() === "set-cookie") ?? []
    expect(cookies.length).toBe(2)
    expect(head?.headers.filter(([name]) => name === "x-repeat").length).toBe(2)
    const nativeResponse = new Response(null, { headers: head?.headers })
    expect(nativeResponse.headers.getSetCookie().length).toBe(2)
    expect(messages.at(-1)?.type).toBe("end")
  } finally {
    host.close()
  }
})

test("wire header syntax validation rejects injection and non-HTTP bytes before connecting", async () => {
  const f = fixture()
  const host = await f.router.bindHost({ port: 3137 })
  try {
    for (const headers of [
      [["bad name", "value"]],
      [["x-test", "line\r\ninjected: yes"]],
      [["cookie", "bad\u0000value"]],
      [["x-test", "wide\u0100"]],
    ] satisfies [string, string][][]) {
      const messages = await wireHTTP(host, headers)
      expect(messages.map((message) => message.type)).toEqual(["error"])
    }
    expect(f.opened).toBe(0)
    expect(f.received).toBe("")
  } finally {
    host.close()
  }
})

test("invalid raw response headers fail without exposing a wire head", async () => {
  const f = fixture("HTTP/1.1 200 OK\r\nInvalid Name: value\r\nContent-Length: 0\r\n\r\n")
  const host = await f.router.bindHost({ port: 3137 })
  try {
    const messages = await wireHTTP(host, [])
    expect(messages.map((message) => message.type)).toEqual(["error"])
    expect(f.stopped).toBe(1)
  } finally {
    host.close()
  }
})

for (const malformed of ["Broken", "X-Test : value"]) {
  test(`raw response rejects ${malformed.includes(":") ? "whitespace before colon" : "missing colon"} before exposing a head`, async () => {
    const f = fixture(`HTTP/1.1 200 OK\r\n${malformed}\r\nContent-Length: 0\r\n\r\n`)
    const host = await f.router.bindHost({ port: 3137 })
    try {
      const messages = await wireHTTP(host, [])
      expect(messages.map((message) => message.type)).toEqual(["error"])
      expect(f.stopped).toBe(1)
    } finally {
      host.close()
    }
  })
}

test("valid response OWS and duplicate fields survive raw header validation", async () => {
  const f = fixture(
    "HTTP/1.1 200 OK\r\nX-Test:\t value \t\r\nSet-Cookie: first=1; Path=/\r\nSet-Cookie:\tsecond=2; Path=/ \t\r\nContent-Length: 0\r\n\r\n",
  )
  const host = await f.router.bindHost({ port: 3137 })
  try {
    const messages = await wireHTTP(host, [])
    const head = messages.find((message) => message.type === "head")
    expect(head?.headers.find(([name]) => name === "x-test")?.[1] === "value").toBe(true)
    expect(head?.headers.filter(([name]) => name === "set-cookie").length).toBe(2)
    expect(messages.at(-1)?.type).toBe("end")
    expect(f.stopped).toBe(1)
  } finally {
    host.close()
  }
})

test("raw response controls cannot disappear through value trimming", async () => {
  const f = fixture("HTTP/1.1 200 OK\r\nX-Test: \vvalue\v\r\nContent-Length: 0\r\n\r\n")
  const host = await f.router.bindHost({ port: 3137 })
  try {
    const messages = await wireHTTP(host, [])
    expect(messages.map((message) => message.type)).toEqual(["error"])
    expect(f.stopped).toBe(1)
  } finally {
    host.close()
  }
})

test("malformed interim response fields fail before a final response head", async () => {
  const f = fixture(
    "HTTP/1.1 100 Continue\r\nBroken\r\n\r\nHTTP/1.1 200 OK\r\nContent-Length: 0\r\n\r\n",
  )
  const host = await f.router.bindHost({ port: 3137 })
  try {
    const messages = await wireHTTP(host, [])
    expect(messages.map((message) => message.type)).toEqual(["error"])
    expect(f.stopped).toBe(1)
  } finally {
    host.close()
  }
})

test("WAF-003 oversized response head rejects preview fetch and closes its connection", async () => {
  const f = fixture("HTTP/1.1 200 OK\r\nX: " + "a".repeat(64 * 1024) + "\r\n\r\n")
  const host = await f.router.bindHost({ port: 3137 })
  try {
    await expect(host.fetch(host.authorization, new Request(origin))).rejects.toThrow(
      "head metadata limit",
    )
    expect(f.stopped).toBe(1)
  } finally {
    host.close()
  }
  expect(f.stopped).toBe(1)
})

for (const malformed of ["1g\r\n", "1\r\naXX", "0\r\n" + "X: abc\r\n".repeat(8192) + "\r\n"]) {
  test(`WAF-003 ${malformed.startsWith("0") ? "trailer overflow" : "bad chunk framing"} errors an already resolved preview body and closes the connection`, async () => {
    const f = fixture()
    const host = await f.router.bindHost({ port: 3137 })
    try {
      const pending = host.fetch(host.authorization, new Request(origin))
      await f.peer?.data(encoder.encode("HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n"))
      const response = await pending
      expect(response.status).toBe(200)
      const body = response.text()
      void f.peer?.data(encoder.encode(malformed))
      await expect(body).rejects.toThrow()
      expect(f.stopped).toBe(1)
    } finally {
      host.close()
    }
    expect(f.stopped).toBe(1)
  })
}

test("replacing a server revokes its old binding before it can reach the new listener", async () => {
  const f = fixture()
  const host = await f.router.bindHost({ port: 3137 })
  const errors: string[] = []
  let replacementConnections = 0
  let next: PreviewHostRelay | undefined
  const replacement: PreviewServer = {
    request: f.server.request,
    connect() {
      replacementConnections++
      return { write() {}, close() {} }
    },
  }
  try {
    host.connect(host.authorization, socketRequest(), {
      data() {},
      end() {},
      error(message) {
        errors.push(message)
      },
    })
    f.router.register(3137, replacement)
    expect(host.closed).toBe(true)
    expect(f.stopped).toBe(1)
    expect(errors).toHaveLength(1)
    expect(() =>
      host.connect(host.authorization, socketRequest(), {
        data() {},
        end() {},
        error() {},
      }),
    ).toThrow()
    await expect(host.fetch(host.authorization, new Request(origin))).rejects.toThrow()
    expect(replacementConnections).toBe(0)
    expect(() => f.router.url(3137)).toThrow("No authenticated preview host")
    f.router.unregister(3137, f.server)
    expect(f.router.serves(3137)).toBe(true)
    next = await f.router.bindHost({ port: 3137 })
    expect(next.authorization.capability).not.toBe(host.authorization.capability)
    expect(
      next.connect(next.authorization, socketRequest(), {
        data() {},
        end() {},
        error() {},
      }),
    ).not.toBeNull()
    expect(replacementConnections).toBe(1)
  } finally {
    next?.close()
    host.close()
  }
})

test("registering the same server preserves its live binding and connections", async () => {
  const f = fixture()
  const host = await f.router.bindHost({ port: 3137 })
  try {
    const connection = host.connect(host.authorization, socketRequest(), {
      data() {},
      end() {},
      error() {},
    })
    f.router.register(3137, f.server)
    expect(host.closed).toBe(false)
    expect(f.stopped).toBe(0)
    expect(f.router.url(3137)).toBe(`${origin}/`)
    connection?.close()
  } finally {
    host.close()
  }
})

type RetirementFailure = "transport-close" | "sink-error" | "reentrant-unregister"

function retirementFixture(failure: RetirementFailure) {
  const f = fixture()
  let closes = 0
  let writes = 0
  let notifications = 0
  let replacements = 0
  const callbackFailure = new Error(failure)
  const previous: PreviewServer = {
    request: f.server.request,
    connect() {
      return {
        write() {
          writes++
        },
        close() {
          closes++
          if (closes !== 1) return
          if (failure === "transport-close") throw callbackFailure
          if (failure === "reentrant-unregister") f.router.unregister(3137, previous)
        },
      }
    },
  }
  const replacement: PreviewServer = {
    request: f.server.request,
    connect() {
      replacements++
      return { write() {}, close() {} }
    },
  }
  const sink: ConnectionSink = {
    data() {},
    end() {},
    error() {
      notifications++
      if (failure === "sink-error" && notifications === 1) throw callbackFailure
    },
  }
  f.router.register(3137, previous)
  return {
    router: f.router,
    previous,
    replacement,
    sink,
    get closes() {
      return closes
    },
    get writes() {
      return writes
    },
    get notifications() {
      return notifications
    },
    get replacements() {
      return replacements
    },
  }
}

for (const failure of [
  "transport-close",
  "sink-error",
  "reentrant-unregister",
] satisfies RetirementFailure[]) {
  test(`replacement retires every old connection after ${failure}`, async () => {
    const f = retirementFixture(failure)
    const host = await f.router.bindHost({ port: 3137 })
    const first = host.connect(host.authorization, socketRequest(), f.sink)
    const second = host.connect(host.authorization, socketRequest(), f.sink)
    let retirementError: unknown
    try {
      f.router.register(3137, f.replacement)
    } catch (error) {
      retirementError = error
    }
    expect(host.closed).toBe(true)
    expect(f.closes).toBe(2)
    expect(f.notifications).toBe(2)
    const before = f.writes
    first?.write(encoder.encode("late first"))
    second?.write(encoder.encode("late second"))
    expect(f.writes).toBe(before)
    expect(() => host.close()).not.toThrow()
    if (failure === "reentrant-unregister") expect(retirementError).toBeUndefined()
    else expect(retirementError).toBeInstanceOf(AggregateError)
    const fresh = await f.router.bindHost({ port: 3137 })
    try {
      expect(fresh.connect(fresh.authorization, socketRequest(), f.sink)).not.toBeNull()
      expect(f.replacements).toBe(1)
    } finally {
      fresh.close()
    }
  })
}

for (const failure of ["transport-close", "sink-error"] satisfies RetirementFailure[]) {
  for (const action of ["unregister", "rebind"]) {
    test(`${action} retires every old connection after ${failure}`, async () => {
      const f = retirementFixture(failure)
      const host = await f.router.bindHost({ port: 3137 })
      const first = host.connect(host.authorization, socketRequest(), f.sink)
      const second = host.connect(host.authorization, socketRequest(), f.sink)
      if (action === "unregister") {
        expect(() => f.router.unregister(3137, f.previous)).toThrow(AggregateError)
      } else {
        await expect(f.router.bindHost({ port: 3137 })).rejects.toBeInstanceOf(AggregateError)
      }
      expect(host.closed).toBe(true)
      expect(f.closes).toBe(2)
      expect(f.notifications).toBe(2)
      const before = f.writes
      first?.write(encoder.encode("late first"))
      second?.write(encoder.encode("late second"))
      expect(f.writes).toBe(before)
      expect(() => f.router.url(3137)).toThrow("No authenticated preview host")
      expect(f.router.serves(3137)).toBe(action === "rebind")
      f.router.register(3137, f.replacement)
      const fresh = await f.router.bindHost({ port: 3137 })
      try {
        expect(fresh.connect(fresh.authorization, socketRequest(), f.sink)).not.toBeNull()
        expect(f.replacements).toBe(1)
      } finally {
        fresh.close()
      }
    })
  }
}

test("host relay returns null bodies for HEAD, 204, 205, and 304 responses", async () => {
  for (const [method, status, raw] of [
    ["HEAD", 200, "HTTP/1.1 200 OK\r\nContent-Length: 5\r\nX-Check: head\r\n\r\n"],
    ["GET", 204, "HTTP/1.1 204 No Content\r\nX-Check: 204\r\n\r\n"],
    ["GET", 205, "HTTP/1.1 205 Reset Content\r\nContent-Length: 0\r\nX-Check: 205\r\n\r\n"],
    ["GET", 304, "HTTP/1.1 304 Not Modified\r\nX-Check: 304\r\n\r\n"],
  ] as const) {
    const f = fixture(raw)
    const host = await f.router.bindHost({ port: 3137 })
    try {
      const response = await host.fetch(host.authorization, new Request(origin, { method }))
      expect(response.status).toBe(status)
      expect(response.body).toBeNull()
      expect(response.headers.get("content-length")).toBeNull()
      expect(response.headers.get("x-check")).toBeTruthy()
      expect(f.stopped).toBe(1)
    } finally {
      host.close()
    }
  }
})

test("host relay strips all framing headers and preserves non-framing headers", async () => {
  const f = fixture(
    "HTTP/1.1 200 OK\r\nConnection: keep-alive\r\nKeep-Alive: timeout=5\r\nTransfer-Encoding: chunked\r\nX-Custom: kept\r\nContent-Type: text/plain\r\n\r\n2\r\nok\r\n0\r\n\r\n",
  )
  const host = await f.router.bindHost({ port: 3137 })
  try {
    const response = await host.fetch(host.authorization, new Request(origin))
    expect(response.status).toBe(200)
    expect(response.headers.get("connection")).toBeNull()
    expect(response.headers.get("keep-alive")).toBeNull()
    expect(response.headers.get("transfer-encoding")).toBeNull()
    expect(response.headers.get("content-length")).toBeNull()
    expect(response.headers.get("x-custom")).toBe("kept")
    expect(response.headers.get("content-type")).toBe("text/plain")
    expect(await response.text()).toBe("ok")
    expect(f.stopped).toBe(1)
  } finally {
    host.close()
  }
})

test("host relay rejects <200 response statuses in responseHead", async () => {
  const f = fixture("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\n\r\n")
  const host = await f.router.bindHost({ port: 3137 })
  try {
    await expect(host.fetch(host.authorization, new Request(origin))).rejects.toThrow(
      "Invalid preview HTTP response status",
    )
    expect(f.stopped).toBe(1)
  } finally {
    host.close()
  }
})

test("preview entrypoint exports PreviewRequestOptions, PreviewHostDispatcher, and PreviewHostInput", () => {
  const options: PreviewRequestOptions = { host: "preview.example.test" }
  const input: PreviewHostInput = { type: "pull" }
  const dispatcher: PreviewHostDispatcher = {
    async dispatch() {},
  }
  expect(options).toEqual({ host: "preview.example.test" })
  expect(input.type).toBe("pull")
  expect(typeof dispatcher.dispatch).toBe("function")
})

const WINDOW = 1 << 20
const REAL_PORT = 32189

async function realLoopbackFixture(headTimeoutMs?: number) {
  const ns = await NetNamespace.create()
  const helper = new NetHelper(
    createRing(),
    () => Promise.reject(new Error("unexpected external fetch")),
    {},
    ns,
  )
  const router = new PreviewRouter({
    originForPort: (port) => (port === REAL_PORT ? origin : ""),
  })
  const started = Promise.withResolvers<void>()
  const fullWindow = Promise.withResolvers<void>()
  const closed = Promise.withResolvers<void>()
  const chunks: Uint8Array[] = []
  const ends: number[] = []
  const resets: boolean[] = []
  let count = 0
  let peer: LoopbackSocket | undefined
  try {
    const port = ns.listen(REAL_PORT, {
      owner: {},
      handle: 1,
      local: { family: IpFamily.V4, address: "127.0.0.1", port: REAL_PORT },
      accept: (_remote, _local, socket) => {
        peer = socket
        socket.receive({
          data(bytes) {
            count += bytes.length
            chunks.push(bytes)
            started.resolve()
            if (count >= WINDOW) fullWindow.resolve()
          },
          end: () => ends.push(count),
          peerClosed(reset) {
            resets.push(reset)
            closed.resolve()
          },
        })
      },
    })
    expect(port).toBe(REAL_PORT)
    expect(ns.commitListener(ns.address(port)!)).toBe(true)
    router.register(REAL_PORT, helper)
    const host = await router.bindHost({ port: REAL_PORT, headTimeoutMs })
    return {
      host,
      helper,
      router,
      ends,
      resets,
      started: started.promise,
      fullWindow: fullWindow.promise,
      closed: closed.promise,
      server(): LoopbackSocket {
        if (!peer) throw new Error("no accepted peer socket")
        return peer
      },
      bytes: () => Buffer.concat(chunks),
      dispose() {
        host.close()
        helper.dispose()
        ns.dispose()
      },
    }
  } catch (error) {
    helper.dispose()
    ns.dispose()
    throw error
  }
}

test("blocked >1 MiB POST upload resets peer immediately on headTimeoutMs expiry", async () => {
  const f = await realLoopbackFixture(50)
  try {
    const pending = f.host.fetch(
      f.host.authorization,
      new Request(`${origin}/upload`, { method: "POST", body: new Uint8Array(WINDOW + 1) }),
    )
    await f.fullWindow
    await expect(pending).rejects.toThrow("timed out waiting for response headers")
    await f.closed
    expect(f.resets).toEqual([true])
    expect(f.ends).toEqual([])
  } finally {
    f.dispose()
  }
})

test("blocked >1 MiB POST upload resets peer immediately on relay.close() revocation", async () => {
  const f = await realLoopbackFixture(0)
  try {
    const pending = f.host.fetch(
      f.host.authorization,
      new Request(`${origin}/upload`, { method: "POST", body: new Uint8Array(WINDOW + 1) }),
    )
    await f.fullWindow
    f.host.close()
    await expect(pending).rejects.toThrow("Preview host relay closed")
    await f.closed
    expect(f.resets).toEqual([true])
    expect(f.ends).toEqual([])
  } finally {
    f.dispose()
  }
})

test("blocked >1 MiB POST upload resets peer immediately on request.signal abort and wire End", async () => {
  const f1 = await realLoopbackFixture(0)
  const controller = new AbortController()
  try {
    const pending = f1.host.fetch(
      f1.host.authorization,
      new Request(`${origin}/upload`, {
        method: "POST",
        body: new Uint8Array(WINDOW + 1),
        signal: controller.signal,
      }),
    )
    await f1.fullWindow
    controller.abort()
    await expect(pending).rejects.toThrow("aborted")
    await f1.closed
    expect(f1.resets).toEqual([true])
  } finally {
    controller.abort()
    f1.dispose()
  }

  const f2 = await realLoopbackFixture(0)
  try {
    const messages: PreviewHostOutput[] = []
    const exchange: PreviewHostExchange = {
      onmessage: null,
      close() {},
      postMessage(message) {
        messages.push(message)
      },
    }
    const dispatched = f2.host.dispatch(
      {
        type: "http",
        authorization: f2.host.authorization,
        url: `${origin}/upload`,
        method: "POST",
        headers: [],
        body: new Uint8Array(WINDOW + 1).buffer,
      },
      exchange,
    )
    await f2.fullWindow
    exchange.onmessage?.({ type: "end" })
    await dispatched
    await f2.closed
    expect(f2.resets).toEqual([true])
    expect(messages.at(-1)?.type).toBe("error")
  } finally {
    f2.dispose()
  }
})

for (const [status, raw, expectNullBody] of [
  [204, "HTTP/1.1 204 No Content\r\n\r\n", true],
  [205, "HTTP/1.1 205 Reset Content\r\n\r\n", true],
  [304, "HTTP/1.1 304 Not Modified\r\n\r\n", true],
  [200, "HTTP/1.1 200 OK\r\nContent-Length: 0\r\n\r\n", false],
] as const) {
  test(`blocked >1 MiB POST completes cleanly without reset on early ${status}`, async () => {
    const f = await realLoopbackFixture(0)
    try {
      const pending = f.host.fetch(
        f.host.authorization,
        new Request(`${origin}/upload`, { method: "POST", body: new Uint8Array(WINDOW + 1) }),
      )
      await f.fullWindow
      const replyBytes = encoder.encode(raw)
      expect(f.server().write(replyBytes)).toBe(replyBytes.length)
      const response = await pending
      await f.closed
      expect(response.status).toBe(status)
      if (expectNullBody) expect(response.body).toBeNull()
      else {
        expect(response.body).not.toBeNull()
        expect(await response.text()).toBe("")
      }
      expect(f.resets).toEqual([false])
      expect(f.ends).toEqual([WINDOW])
    } finally {
      f.dispose()
    }
  })
}

test("HEAD completes cleanly over real NetHelper without body or reset", async () => {
  const f = await realLoopbackFixture(0)
  try {
    const pending = f.host.fetch(
      f.host.authorization,
      new Request(`${origin}/check`, { method: "HEAD" }),
    )
    await f.started
    const headBytes = decoder.decode(f.bytes())
    expect(headBytes).toStartWith("HEAD /check HTTP/1.1\r\nhost: preview.example.test\r\n")
    const replyBytes = encoder.encode("HTTP/1.1 200 OK\r\nContent-Length: 42\r\n\r\n")
    expect(f.server().write(replyBytes)).toBe(replyBytes.length)
    const response = await pending
    await f.closed
    expect(response.status).toBe(200)
    expect(response.body).toBeNull()
    expect(f.resets).toEqual([false])
  } finally {
    f.dispose()
  }
})

test("real NetHelper preserves public HTTP Host vs translated upgrade Host and drains upgrade close", async () => {
  const f1 = await realLoopbackFixture(0)
  try {
    const pending = f1.host.fetch(f1.host.authorization, new Request(`${origin}/public-host`))
    await f1.started
    expect(decoder.decode(f1.bytes())).toStartWith(
      "GET /public-host HTTP/1.1\r\nhost: preview.example.test\r\n",
    )
    const ok = encoder.encode("HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok")
    expect(f1.server().write(ok)).toBe(ok.length)
    expect(await (await pending).text()).toBe("ok")
    await f1.closed
    expect(f1.resets).toEqual([false])
  } finally {
    f1.dispose()
  }

  const f2 = await realLoopbackFixture(0)
  try {
    const connection = f2.host.connect(
      f2.host.authorization,
      socketRequest(`${origin}/ws`, [
        ["Host", "preview.example.test"],
        ["Origin", origin],
        ["Connection", "Upgrade"],
        ["Upgrade", "websocket"],
      ]),
      { data() {}, end() {}, error() {} },
    )
    expect(connection).not.toBeNull()
    const payload = new Uint8Array(WINDOW + 3).fill(65)
    connection!.write(payload)
    await f2.fullWindow
    connection!.close()
    // Ordered raw-socket drain waits for peer credit before EOF.
    expect(f2.ends).toEqual([])
    f2.server().consumed(WINDOW)
    await f2.closed
    const sent = f2.bytes()
    expect(decoder.decode(sent.subarray(0, 200))).toStartWith(
      `GET /ws HTTP/1.1\r\nHost: localhost:${REAL_PORT}\r\nOrigin: http://localhost:${REAL_PORT}\r\n`,
    )
    expect(f2.resets).toEqual([false])
    expect(f2.ends).toEqual([sent.length])
  } finally {
    f2.dispose()
  }
})

test("immediate server.request(...) === false fails promptly even with headTimeoutMs: 0", async () => {
  const router = new PreviewRouter({
    originForPort: () => origin,
  })
  let calls = 0
  router.register(3137, {
    request() {
      calls++
      return false
    },
    connect() {
      return null
    },
  })
  const host = await router.bindHost({ port: 3137, headTimeoutMs: 0 })
  try {
    await expect(host.fetch(host.authorization, new Request(`${origin}/missing`))).rejects.toThrow(
      "No preview server on port 3137",
    )
    expect(calls).toBe(1)
  } finally {
    host.close()
  }
})

function blockedUploadStream() {
  let cancelCalls = 0
  let resolveCancel = () => {}
  const stream = new ReadableStream<Uint8Array>({
    pull() {
      return new Promise(() => {})
    },
    cancel() {
      cancelCalls++
      return new Promise<void>((resolve) => {
        resolveCancel = resolve
      })
    },
  })
  return {
    stream,
    get cancelCalls() {
      return cancelCalls
    },
    settleCancel: () => resolveCancel(),
  }
}

for (const trigger of ["abort", "close"] as const) {
  test(`cancellable upload body rejects immediately on ${trigger} with pending cancel() and zero connections`, async () => {
    const f = fixture()
    const host = await f.router.bindHost({ port: 3137 })
    const upload = blockedUploadStream()
    const controller = new AbortController()
    const request = new Request(`${origin}/stream`, {
      method: "POST",
      body: upload.stream,
      signal: controller.signal,
    })
    try {
      const pending = host.fetch(host.authorization, request)
      await Bun.sleep(5)
      if (trigger === "abort") controller.abort()
      else host.close()
      await expect(pending).rejects.toThrow(
        trigger === "abort" ? "Preview request aborted" : "Preview host relay closed",
      )
      // Must hold BEFORE settling the underlying source's pending cancel() promise.
      expect(upload.cancelCalls).toBe(1)
      expect(f.opened).toBe(0)
    } finally {
      upload.settleCancel()
      controller.abort()
      host.close()
    }
  })
}

test("headTimeoutMs keeps armed across interim 100/103, clears on final head, supports 0, and validates input", async () => {
  const f = fixture()
  for (const invalid of [-1, -0.5, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY])
    await expect(f.router.bindHost({ port: 3137, headTimeoutMs: invalid })).rejects.toThrow(
      TypeError,
    )

  // Interim 100 and 103 leave the head timeout armed.
  const timed = await f.router.bindHost({ port: 3137, headTimeoutMs: 30 })
  try {
    const pending = timed.fetch(timed.authorization, new Request(`${origin}/interim`))
    await f.peer?.data(
      encoder.encode(
        "HTTP/1.1 100 Continue\r\n\r\nHTTP/1.1 103 Early Hints\r\nLink: </app.js>; rel=preload\r\n\r\n",
      ),
    )
    await expect(pending).rejects.toThrow("timed out waiting for response headers")
    expect(f.stopped).toBe(1)
  } finally {
    timed.close()
  }

  // Final head clears the timer so a slow streaming body succeeds.
  const fSlow = fixture()
  const slowHost = await fSlow.router.bindHost({ port: 3137, headTimeoutMs: 25 })
  try {
    const pending = slowHost.fetch(slowHost.authorization, new Request(`${origin}/slow-body`))
    void fSlow.peer?.data(encoder.encode("HTTP/1.1 200 OK\r\nContent-Length: 4\r\n\r\n"))
    const response = await pending
    await Bun.sleep(45)
    void fSlow.peer?.data(encoder.encode("done"))
    expect(await response.text()).toBe("done")
    expect(fSlow.stopped).toBe(1)
  } finally {
    slowHost.close()
  }

  // headTimeoutMs: 0 disables the timer while still allowing abort and close.
  const fZero = fixture()
  const zeroHost = await fZero.router.bindHost({ port: 3137, headTimeoutMs: 0 })
  const ac = new AbortController()
  try {
    const pending = zeroHost.fetch(
      zeroHost.authorization,
      new Request(`${origin}/no-timeout`, { signal: ac.signal }),
    )
    await Bun.sleep(20)
    ac.abort()
    await expect(pending).rejects.toThrow("aborted")
    expect(fZero.stopped).toBe(1)
  } finally {
    ac.abort()
    zeroHost.close()
  }
})

test("new Response construction throw cancels body without masking the error even if cancel rejects", async () => {
  const f = fixture()
  const host = await f.router.bindHost({ port: 3137 })
  const OriginalResponse = globalThis.Response
  const constructionError = new RangeError("simulated Response construction failure")
  const unhandled: unknown[] = []
  const onUnhandled = (reason: unknown) => {
    unhandled.push(reason)
  }
  process.on("unhandledRejection", onUnhandled)
  let cancelObserved = 0
  class ThrowingResponse extends OriginalResponse {
    constructor(body?: BodyInit | null, _init?: ResponseInit) {
      super()
      if (body instanceof ReadableStream) {
        const realCancel = body.cancel.bind(body)
        body.cancel = () => {
          cancelObserved++
          void realCancel().catch(() => {})
          return Promise.reject(new Error("cancel rejected"))
        }
      }
      throw constructionError
    }
  }
  globalThis.Response = ThrowingResponse
  try {
    const pending = host.fetch(host.authorization, new Request(`${origin}/bad-response`))
    void f.peer?.data(encoder.encode("HTTP/1.1 200 OK\r\nContent-Length: 5\r\n\r\nhi"))
    await expect(pending).rejects.toBe(constructionError)
    expect(cancelObserved).toBe(1)
    expect(f.stopped).toBe(1)
    await Bun.sleep(10)
    expect(unhandled).toEqual([])
  } finally {
    globalThis.Response = OriginalResponse
    process.off("unhandledRejection", onUnhandled)
    host.close()
  }
})

for (const failFrame of ["accepted", "head", "data", "error"] as const) {
  test(`dispatchHTTP handles throwing postMessage on ${failFrame} and throwing exchange.close cleanly`, async () => {
    const f = fixture("HTTP/1.1 200 OK\r\nContent-Length: 5\r\n\r\nhe")
    const host = await f.router.bindHost({ port: 3137 })
    const open: PreviewHostOpen = {
      type: "http",
      authorization:
        failFrame === "error" ? { ...host.authorization, capability: "wrong" } : host.authorization,
      url: `${origin}/http-post-fail`,
      method: "GET",
      headers: [],
      body: null,
    }
    const exchange: PreviewHostExchange = {
      onmessage: null,
      postMessage(message) {
        if (message.type === failFrame) throw new Error(`post ${failFrame} failed`)
      },
      close() {
        throw new Error("exchange close failed")
      },
    }
    try {
      await host.dispatch(open, exchange)
      expect(exchange.onmessage).toBeNull()
      if (failFrame !== "error") expect(f.stopped).toBe(1)
    } finally {
      host.close()
    }
  })
}

test("dispatchHTTP and dispatchSocket handle malformed exchange.onmessage inputs safely", async () => {
  const f = fixture()
  const host = await f.router.bindHost({ port: 3137 })
  try {
    const httpMessages: PreviewHostOutput[] = []
    const httpExchange: PreviewHostExchange = {
      onmessage: null,
      close() {},
      postMessage(message) {
        httpMessages.push(message)
      },
    }
    const httpDone = host.dispatch(
      {
        type: "http",
        authorization: host.authorization,
        url: `${origin}/malformed-http`,
        method: "GET",
        headers: [],
        body: null,
      },
      httpExchange,
    )
    const sendHttp = httpExchange.onmessage as ((value: unknown) => void) | null
    sendHttp?.(null)
    await httpDone
    expect(httpMessages.at(-1)?.type).toBe("error")
    expect(f.stopped).toBe(1)

    const socketMessages: PreviewHostOutput[] = []
    const socketExchange: PreviewHostExchange = {
      onmessage: null,
      close() {},
      postMessage(message) {
        socketMessages.push(message)
      },
    }
    const socketDone = host.dispatch(
      {
        type: "socket",
        authorization: host.authorization,
        ...socketRequest(`${origin}/malformed-socket`),
      },
      socketExchange,
    )
    const sendSocket = socketExchange.onmessage as ((value: unknown) => void) | null
    sendSocket?.(null)
    await socketDone
    expect(socketMessages).toEqual([
      { type: "accepted" },
      { type: "error", message: "Invalid preview socket input" },
    ])
  } finally {
    host.close()
  }
})

for (const mode of ["accepted", "mid-drain", "post-ready"] as const) {
  test(`dispatchSocket settles once and closes once on ${mode} postMessage failure`, async () => {
    const router = new PreviewRouter({ originForPort: () => origin })
    let closes = 0
    let peerSink: ConnectionSink | undefined
    router.register(3137, {
      request: () => false,
      connect(_port, sink) {
        peerSink = sink
        if (mode !== "post-ready") {
          void sink.data(encoder.encode("first"))
          void sink.data(encoder.encode("second"))
        }
        return {
          write() {},
          close() {
            closes++
            throw new Error("socket close failed")
          },
        }
      },
    })
    const host = await router.bindHost({ port: 3137 })
    const posted: string[] = []
    let dataPosts = 0
    const exchange: PreviewHostExchange = {
      onmessage: null,
      close() {
        throw new Error("exchange close failed")
      },
      postMessage(message) {
        const label = message.type === "data" ? decoder.decode(message.chunk) : message.type
        posted.push(label)
        if (mode === "accepted" && message.type === "accepted") throw new Error("accepted boom")
        if (mode === "mid-drain" && message.type === "data" && ++dataPosts === 1)
          throw new Error("mid-drain boom")
        if (mode === "post-ready" && message.type === "data") throw new Error("post-ready boom")
      },
    }
    try {
      const completed = host.dispatch(
        { type: "socket", authorization: host.authorization, ...socketRequest(`${origin}/ws`) },
        exchange,
      )
      if (mode === "post-ready") {
        void peerSink?.data(encoder.encode("live"))
      }
      await completed
      expect(closes).toBe(1)
      expect(exchange.onmessage).toBeNull()
      if (mode === "accepted") expect(posted).not.toContain("first")
      if (mode !== "post-ready") expect(posted).not.toContain("second")
    } finally {
      host.close()
    }
  })
}

test("fetch rejects a consumed Request after timeout without opening another server call", async () => {
  let calls = 0
  const router = new PreviewRouter({ originForPort: () => origin })
  router.register(3138, {
    request(_port, _req, _sink, options) {
      calls++
      options?.signal?.addEventListener("abort", () => {}, { once: true })
      return true
    },
    connect: () => null,
  })
  const host = await router.bindHost({ port: 3138, headTimeoutMs: 15 })
  try {
    const req = new Request(`${origin}/resource`, { method: "PUT", body: "payload" })
    await expect(host.fetch(host.authorization, req)).rejects.toThrow("timed out")
    expect(calls).toBe(1)
    expect(req.bodyUsed).toBe(true)
    await expect(host.fetch(host.authorization, req)).rejects.toThrow(TypeError)
    expect(calls).toBe(1)
  } finally {
    host.close()
  }
})

test("fetch rejects a partially read unlocked Request body without opening a server call", async () => {
  let calls = 0
  const router = new PreviewRouter({ originForPort: () => origin })
  router.register(3139, {
    request() {
      calls++
      return true
    },
    connect: () => null,
  })
  const host = await router.bindHost({ port: 3139 })
  try {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode("first-"))
        controller.enqueue(encoder.encode("second"))
        controller.close()
      },
    })
    const req = new Request(`${origin}/resource`, { method: "PUT", body: stream })
    const reader = req.body!.getReader()
    await reader.read()
    reader.releaseLock()
    expect(req.bodyUsed).toBe(true)
    expect(req.body!.locked).toBe(false)
    await expect(host.fetch(host.authorization, req)).rejects.toThrow(TypeError)
    expect(calls).toBe(0)
  } finally {
    host.close()
  }
})

test("fetch preserves ArrayBuffer and offset Uint16Array stream chunks and rejects non-binary chunks", async () => {
  const received: Uint8Array[] = []
  const router = new PreviewRouter({ originForPort: () => origin })
  router.register(3140, {
    request(_port, req, sink) {
      received.push(new Uint8Array(req.body ?? new Uint8Array(0)))
      sink.head({ status: 204, statusText: "No Content", headers: [] })
      sink.end()
      return true
    },
    connect: () => null,
  })
  const host = await router.bindHost({ port: 3140 })
  try {
    const abStream = new ReadableStream<unknown>({
      start(controller) {
        controller.enqueue(new Uint8Array([65, 66]).buffer)
        controller.close()
      },
    })
    const abResponse = await host.fetch(
      host.authorization,
      new Request(`${origin}/ab`, { method: "PUT", body: abStream as BodyInit }),
    )
    expect(abResponse.status).toBe(204)
    expect(Array.from(received[0]!)).toEqual([65, 66])

    const backing = new Uint8Array([0x10, 0x20, 0x34, 0x12, 0x78, 0x56, 0x90, 0xa0]).buffer
    const u16View = new Uint16Array(backing, 2, 2)
    const u16Stream = new ReadableStream<unknown>({
      start(controller) {
        controller.enqueue(u16View)
        controller.close()
      },
    })
    const u16Response = await host.fetch(
      host.authorization,
      new Request(`${origin}/u16`, { method: "PUT", body: u16Stream as BodyInit }),
    )
    expect(u16Response.status).toBe(204)
    expect(Array.from(received[1]!)).toEqual([0x34, 0x12, 0x78, 0x56])

    let badCancellations = 0
    const badStream = new ReadableStream<unknown>({
      start(controller) {
        controller.enqueue("not-binary")
      },
      cancel() {
        badCancellations++
      },
    })
    await expect(
      host.fetch(
        host.authorization,
        new Request(`${origin}/bad`, { method: "PUT", body: badStream as BodyInit }),
      ),
    ).rejects.toThrow(TypeError)
    expect(badCancellations).toBe(1)
    expect(received.length).toBe(2)
  } finally {
    host.close()
  }
})

test("fetch handles Request implementations where request.body is undefined (Firefox)", async () => {
  const received: (string | null)[] = []
  const router = new PreviewRouter({ originForPort: () => origin })
  router.register(3141, {
    request(_port, req, sink) {
      received.push(req.body ? decoder.decode(req.body) : null)
      sink.head({ status: 204, statusText: "No Content", headers: [] })
      sink.end()
      return true
    },
    connect: () => null,
  })
  const host = await router.bindHost({ port: 3141 })
  try {
    const firefoxGet = {
      url: `${origin}/get`,
      method: "GET",
      headers: new Headers(),
      body: undefined,
      bodyUsed: false,
      signal: new AbortController().signal,
      arrayBuffer: () => Promise.reject(new Error("GET must not call arrayBuffer")),
    } as unknown as Request
    const getResponse = await host.fetch(host.authorization, firefoxGet)
    expect(getResponse.status).toBe(204)
    expect(received).toEqual([null])

    const firefoxPost = {
      url: `${origin}/post`,
      method: "POST",
      headers: new Headers(),
      body: undefined,
      bodyUsed: false,
      signal: new AbortController().signal,
      arrayBuffer: () => Promise.resolve(encoder.encode("gecko-body").buffer),
    } as unknown as Request
    const postResponse = await host.fetch(host.authorization, firefoxPost)
    expect(postResponse.status).toBe(204)
    expect(received).toEqual([null, "gecko-body"])

    const abortController = new AbortController()
    const stalledPost = {
      url: `${origin}/stalled`,
      method: "POST",
      headers: new Headers(),
      body: undefined,
      bodyUsed: false,
      signal: abortController.signal,
      arrayBuffer: () => new Promise<ArrayBuffer>(() => {}),
    } as unknown as Request
    const pending = host.fetch(host.authorization, stalledPost)
    await Bun.sleep(5)
    abortController.abort()
    await expect(pending).rejects.toThrow("Preview request aborted")
    expect(received).toHaveLength(2)
  } finally {
    host.close()
  }
})
