import { expect, test } from "bun:test"
import { isBodylessHttpResponse } from "../browser/net/http1"
import { PreviewRouter, type PreviewServer } from "../preview/preview"
import { isPreviewFramingHeader } from "../preview/preview-protocol"
import { activated } from "../preview/service-worker-activation"

test("replacing a registered server preserves it when an older owner unregisters", () => {
  const router = new PreviewRouter({
    originForPort: (port) => `https://p${port}.preview.test`,
  })
  const server: PreviewServer = {
    request: () => false,
    connect: () => null,
  }
  const replacement: PreviewServer = { ...server }
  router.register(8123, server)
  router.register(8123, replacement)
  router.unregister(8123, server)
  expect(router.serves(8123)).toBe(true)
  router.unregister(8123, replacement)
  expect(router.serves(8123)).toBe(false)
})

test("isPreviewFramingHeader matches framing headers case-insensitively and passes others through", () => {
  for (const name of [
    "connection",
    "Connection",
    "CONNECTION",
    "keep-alive",
    "Keep-Alive",
    "transfer-encoding",
    "Transfer-Encoding",
    "content-length",
    "Content-Length",
  ])
    expect(isPreviewFramingHeader(name)).toBe(true)
  for (const name of [
    "content-type",
    "set-cookie",
    "x-custom",
    "upgrade",
    "host",
    "cache-control",
    "",
  ])
    expect(isPreviewFramingHeader(name)).toBe(false)
})

test("isBodylessHttpResponse matches HEAD and final null-body statuses", () => {
  for (const [method, status] of [
    ["HEAD", 200],
    ["HEAD", 404],
    ["HEAD", 500],
    ["head", 200],
    ["GET", 204],
    ["GET", 205],
    ["GET", 304],
    ["POST", 204],
    ["POST", 205],
  ] as const)
    expect(isBodylessHttpResponse(method, status)).toBe(true)
  for (const [method, status] of [
    ["GET", 101],
    ["GET", 103],
    ["GET", 200],
    ["GET", 201],
    ["GET", 404],
    ["GET", 500],
    ["POST", 200],
  ] as const)
    expect(isBodylessHttpResponse(method, status)).toBe(false)
})

test("activation helper observes activation and redundant failures outside worker scope", async () => {
  class Worker extends EventTarget {
    state: ServiceWorkerState = "installing"
  }
  const worker = new Worker()
  const registration = { installing: worker } as unknown as ServiceWorkerRegistration
  const ready = activated(registration)
  worker.state = "activated"
  worker.dispatchEvent(new Event("statechange"))
  await ready
  await activated(registration)
  worker.state = "redundant"
  await expect(activated(registration)).rejects.toThrow("redundant")
  await expect(activated({} as ServiceWorkerRegistration)).rejects.toThrow("no worker")
})

test("activation helper accepts an active worker whose state object never updates", async () => {
  // WebKit: a second page registering at the same moment gets the active worker with its state
  // still "installing" and no later statechange. The active slot alone means it is activating or
  // activated, so the helper must not wait on that object.
  class Worker extends EventTarget {
    state: ServiceWorkerState = "installing"
  }
  const stale = {
    installing: null,
    waiting: null,
    active: new Worker(),
  } as unknown as ServiceWorkerRegistration
  await activated(stale)
  for (const state of ["installed", "activating", "activated"] as const) {
    const active = new Worker()
    active.state = state
    await activated({
      installing: null,
      waiting: null,
      active,
    } as unknown as ServiceWorkerRegistration)
  }

  // An active worker already marked redundant is a failure, not a ready worker: the spec updates
  // its state before it clears the active slot.
  const gone = new Worker()
  gone.state = "redundant"
  await expect(
    activated({
      installing: null,
      waiting: null,
      active: gone,
    } as unknown as ServiceWorkerRegistration),
  ).rejects.toThrow("redundant")

  // A newer installing worker is still awaited, even while an older one is active.
  const next = new Worker()
  const updating = {
    installing: next,
    waiting: null,
    active: new Worker(),
  } as unknown as ServiceWorkerRegistration
  let settled = false
  const ready = activated(updating).then(() => {
    settled = true
  })
  await Promise.resolve()
  expect(settled).toBe(false)
  next.state = "activated"
  next.dispatchEvent(new Event("statechange"))
  await ready
  expect(settled).toBe(true)
})

test("PreviewRouter.close attempts every bound relay even when an earlier relay close throws", async () => {
  const router = new PreviewRouter({
    originForPort: (port) => `https://p${port}.preview.test`,
  })
  const closed: number[] = []
  const server = (port: number): PreviewServer => ({
    request: () => false,
    connect() {
      return {
        async write() {},
        close() {
          closed.push(port)
          if (port === 8123) throw new Error("first relay close boom")
        },
      }
    },
  })
  router.register(8123, server(8123))
  router.register(8124, server(8124))
  const relay1 = await router.bindHost({ port: 8123 })
  const relay2 = await router.bindHost({ port: 8124 })
  const sink = { data() {}, end() {}, error() {} }
  const req = (port: number) => ({
    url: `https://p${port}.preview.test/`,
    method: "GET",
    headers: [
      ["upgrade", "websocket"],
      ["connection", "Upgrade"],
    ] as [string, string][],
  })
  expect(relay1.connect(relay1.authorization, req(8123), sink)).not.toBeNull()
  expect(relay2.connect(relay2.authorization, req(8124), sink)).not.toBeNull()
  let caught: unknown
  try {
    router.close()
  } catch (error) {
    caught = error
  }
  expect(caught).toBeInstanceOf(AggregateError)
  const inner = (caught as AggregateError).errors[0]
  expect(inner).toBeInstanceOf(AggregateError)
  expect((inner as AggregateError).errors[0]).toMatchObject({ message: "first relay close boom" })
  expect(closed).toEqual([8123, 8124])
  expect(() => router.url(8123)).toThrow()
  expect(() => router.url(8124)).toThrow()
  expect(router.serves(8123)).toBe(true)
  expect(router.serves(8124)).toBe(true)
})
