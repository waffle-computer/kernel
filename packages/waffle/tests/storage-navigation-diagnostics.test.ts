import { expect, setDefaultTimeout, test } from "bun:test"
import { createRequire } from "node:module"
import { resolve } from "node:path"
import { stripVTControlCharacters } from "node:util"
import { BrowserRunnerLifecycle } from "../testing/browser-runner-lifecycle.ts"
import { forwardBrowserLog } from "../testing/browser-log.ts"
import {
  navigationServerError,
  storageNavigationResponse,
  type NavigationServerEvent,
} from "../testing/storage-navigation-diagnostics.ts"
import { CHILD_LIMIT_MS, SUBPROCESS_TEST_MS } from "./subprocess-caps.ts"
import { hostileErrorField } from "./fixtures/hostile-error.ts"

setDefaultTimeout(SUBPROCESS_TEST_MS)

test("the browser log forwarder hands Playwright's pw:browser lines to its sink until restored", () => {
  const { debug } = createRequire(import.meta.resolve("playwright"))(
    "playwright-core/lib/utilsBundle",
  ) as {
    debug: (namespace: string) => ((message: string) => void) & { useColors: boolean }
  }
  const lines: string[] = []
  const restore = forwardBrowserLog((line) => lines.push(line))
  try {
    const browser = debug("pw:browser")
    browser("[pid=7][err] FORWARDED_COLOR_DEFAULT")
    // Exercise both colorized (TTY / DEBUG_COLORS=1) and plain formatting on every run.
    browser.useColors = !browser.useColors
    browser("[pid=7][err] FORWARDED_COLOR_TOGGLED")
    debug("pw:protocol")("NOT_BROWSER")
  } finally {
    restore()
  }
  debug("pw:browser")("[pid=7][err] AFTER_RESTORE")

  const plain = lines.map(stripVTControlCharacters)
  expect(
    plain.some((line) => line.includes("pw:browser [pid=7][err] FORWARDED_COLOR_DEFAULT")),
  ).toBe(true)
  expect(
    plain.some((line) => line.includes("pw:browser [pid=7][err] FORWARDED_COLOR_TOGGLED")),
  ).toBe(true)
  expect(plain.some((line) => line.includes("NOT_BROWSER"))).toBe(false)
  expect(plain.some((line) => line.includes("AFTER_RESTORE"))).toBe(false)
})

test("request abort is recorded once without changing the constructed response", async () => {
  const controller = new AbortController()
  const request = new Request("http://127.0.0.1/", { signal: controller.signal })
  const events: NavigationServerEvent[] = []

  const response = storageNavigationResponse(request, { "/": "ok" }, (event) => events.push(event))
  controller.abort()
  controller.abort()

  expect(response.status).toBe(200)
  expect(await response.text()).toBe("ok")
  expect(events).toEqual([
    { kind: "request", method: "GET", path: "/" },
    { kind: "response-constructed", path: "/", status: 200 },
    { kind: "request-aborted", path: "/" },
  ])
})

const navigationResponseCases = [
  {
    path: "/module.wasm",
    body: new Blob(["wasm fixture"], { type: "application/wasm" }),
    status: 200,
    contentType: "application/wasm",
    text: "wasm fixture",
  },
  {
    path: "/data.bin",
    body: new Blob(["binary fixture"], { type: "application/octet-stream" }),
    status: 200,
    contentType: "application/octet-stream",
    text: "binary fixture",
  },
  {
    path: "/empty.js",
    body: new Blob(["empty JS"]),
    status: 200,
    contentType: "text/javascript",
    text: "empty JS",
  },
  {
    path: "/empty.wasm",
    body: new Blob(["empty WASM"]),
    status: 200,
    contentType: "text/html",
    text: "empty WASM",
  },
  {
    path: "/index.js",
    body: "export {}",
    status: 200,
    contentType: "text/javascript",
    text: "export {}",
  },
  {
    path: "/",
    body: "<!doctype html><title>Storage tests</title>",
    status: 200,
    contentType: "text/html",
    text: "<!doctype html><title>Storage tests</title>",
  },
  {
    path: "/missing",
    body: undefined,
    status: 404,
    contentType: "text/html",
    text: "Not found",
  },
]

for (const testCase of navigationResponseCases)
  test(`navigation response ${testCase.path} preserves its body, headers, and events`, async () => {
    const events: NavigationServerEvent[] = []
    const routes = testCase.body === undefined ? {} : { [testCase.path]: testCase.body }

    const response = storageNavigationResponse(
      new Request(`http://127.0.0.1${testCase.path}`),
      routes,
      (event) => events.push(event),
    )

    expect(response.status).toBe(testCase.status)
    expect(response.headers.get("content-type")).toBe(testCase.contentType)
    expect(response.headers.get("Cross-Origin-Opener-Policy")).toBe("same-origin")
    expect(response.headers.get("Cross-Origin-Embedder-Policy")).toBe("require-corp")
    expect(response.headers.get("cache-control")).toBe("no-store")
    expect(await response.text()).toBe(testCase.text)
    expect(events).toEqual([
      { kind: "request", method: "GET", path: testCase.path },
      { kind: "response-constructed", path: testCase.path, status: testCase.status },
    ])
  })

test("navigation response preserves a real Bun WASM build artifact MIME", async () => {
  const wasm = new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0])
  const build = await Bun.build({
    entrypoints: [resolve(import.meta.dir, "entry.ts")],
    target: "browser",
    plugins: [
      {
        name: "navigation-wasm-fixture",
        setup(builder) {
          builder.onResolve({ filter: /.*/ }, ({ path }) => ({
            path,
            namespace: "navigation-wasm-fixture",
          }))
          builder.onLoad({ filter: /entry\.ts$/, namespace: "navigation-wasm-fixture" }, () => ({
            contents: 'import url from "./module.wasm"; console.log(url);',
            loader: "ts",
          }))
          builder.onLoad({ filter: /module\.wasm$/, namespace: "navigation-wasm-fixture" }, () => ({
            contents: wasm,
            loader: "file",
          }))
        },
      },
    ],
  })
  expect(build.success).toBe(true)
  const artifact = build.outputs.find((output) => output.path.endsWith(".wasm"))
  expect(artifact).toBeDefined()
  if (!artifact) return
  expect(artifact.type).toBe("application/wasm")
  expect(artifact instanceof Blob).toBe(false)
  const events: NavigationServerEvent[] = []

  const response = storageNavigationResponse(
    new Request("http://127.0.0.1/module.wasm"),
    { "/module.wasm": artifact },
    (event) => events.push(event),
  )

  expect(response.status).toBe(200)
  expect(response.headers.get("content-type")).toBe("application/wasm")
  expect(response.headers.get("Cross-Origin-Opener-Policy")).toBe("same-origin")
  expect(response.headers.get("Cross-Origin-Embedder-Policy")).toBe("require-corp")
  expect(response.headers.get("cache-control")).toBe("no-store")
  expect(new Uint8Array(await response.arrayBuffer())).toEqual(wasm)
  expect(events).toEqual([
    { kind: "request", method: "GET", path: "/module.wasm" },
    { kind: "response-constructed", path: "/module.wasm", status: 200 },
  ])
})

test("real loopback preserves the root response and records only local server milestones", async () => {
  const interruptListeners = process.listenerCount("SIGINT")
  const terminateListeners = process.listenerCount("SIGTERM")
  const lifecycle = new BrowserRunnerLifecycle(60_000, 5)
  const events: NavigationServerEvent[] = []
  try {
    const origin = lifecycle.serve(
      { "/": "<!doctype html><title>Storage tests</title>" },
      0,
      () => (event) => events.push(event),
    )

    const response = await fetch(origin)

    expect(response.status).toBe(200)
    expect(response.headers.get("Cross-Origin-Opener-Policy")).toBe("same-origin")
    expect(response.headers.get("Cross-Origin-Embedder-Policy")).toBe("require-corp")
    expect(response.headers.get("cache-control")).toBe("no-store")
    expect(response.headers.get("content-type")).toBe("text/html")
    expect(await response.text()).toBe("<!doctype html><title>Storage tests</title>")
    expect(events).toEqual([
      { kind: "request", method: "GET", path: "/" },
      { kind: "response-constructed", path: "/", status: 200 },
    ])
  } finally {
    await lifecycle.close()
  }
  expect(process.listenerCount("SIGINT")).toBe(interruptListeners)
  expect(process.listenerCount("SIGTERM")).toBe(terminateListeners)
})

test("throwing request, response, and abort observers preserve the response", async () => {
  const controller = new AbortController()
  const request = new Request("http://127.0.0.1/", { signal: controller.signal })

  const response = storageNavigationResponse(request, { "/": "ok" }, () => {
    throw new Error("diagnostic observer failure")
  })
  controller.abort()

  expect(response.status).toBe(200)
  expect(await response.text()).toBe("ok")
})

for (const mode of ["acquire", "emit"])
  test(`real loopback survives throwing observer ${mode}`, async () => {
    const lifecycle = new BrowserRunnerLifecycle(60_000, 5)
    const getObserver = () => {
      if (mode === "acquire") throw new Error("diagnostic acquisition failure")
      return () => {
        throw new Error("diagnostic emission failure")
      }
    }
    try {
      const origin = lifecycle.serve({ "/": "ok" }, 0, getObserver)

      const response = await fetch(origin)

      expect(response.status).toBe(200)
      expect(await response.text()).toBe("ok")
    } finally {
      await lifecycle.close()
    }
  })

test("real route errors remain outside diagnostic guards", () => {
  const routes: Record<string, Blob | string> = {
    get "/"(): string {
      throw new TypeError("real route failure")
    },
  }

  expect(() =>
    storageNavigationResponse(new Request("http://127.0.0.1/"), routes, () => {
      throw new Error("diagnostic observer failure")
    }),
  ).toThrow("real route failure")
})

test("throwing error observers leave real route errors to Bun", () => {
  const script = `import { BrowserRunnerLifecycle } from ${JSON.stringify(resolve(import.meta.dir, "../testing/browser-runner-lifecycle.ts"))};
    const lifecycle = new BrowserRunnerLifecycle(60000, 5);
    const routes = { get "/fail"() { throw new TypeError("real route failure"); } };
    try {
      const origin = lifecycle.serve(routes, 0, () => () => { throw new Error("diagnostic observer failure"); });
      const response = await fetch(origin + "/fail");
      console.log(JSON.stringify({ status: response.status }));
    } finally {
      await lifecycle.close();
    }`

  const result = Bun.spawnSync([process.execPath, "--eval", script], { timeout: CHILD_LIMIT_MS })

  expect(result.stdout.toString()).toBe('{"status":500}\n')
  expect(result.stderr.toString()).toContain("real route failure")
  expect(result.stderr.toString()).not.toContain("diagnostic observer failure")
})

test("server errors snapshot mutable categories and contain accessor failures", () => {
  const changing = new Error("secret message")
  const throwing = new Error("secret message")
  let changingReads = 0
  let throwingReads = 0
  hostileErrorField(changing, "name", {
    get() {
      return ++changingReads === 1 ? "TypeError" : "SyntheticSensitiveMarker"
    },
  })
  hostileErrorField(throwing, "name", {
    get() {
      throwingReads++
      throw new Error("accessor failure")
    },
  })

  expect(navigationServerError(changing)).toEqual({ kind: "server-error", name: "TypeError" })
  expect(navigationServerError(throwing)).toEqual({ kind: "server-error", name: "Error" })
  expect(changingReads).toBe(1)
  expect(throwingReads).toBe(1)
})

test("server errors retain only their error category", () => {
  const synthetic = new TypeError("secret message")
  synthetic.name = "SensitiveCategoryProbe token=synthetic-test-token"
  expect(navigationServerError(synthetic)).toEqual({
    kind: "server-error",
    name: "Error",
  })
  expect(navigationServerError(new TypeError("secret message"))).toEqual({
    kind: "server-error",
    name: "TypeError",
  })
  expect(navigationServerError("secret message")).toEqual({
    kind: "server-error",
    name: "NonError",
  })
})
