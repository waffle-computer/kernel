/** Browsers and their contexts are closed whatever happens to one of them. */
import { expect, test } from "bun:test"
import {
  closeBrowserResources,
  stopBrowserResource,
  type BrowserResourceOwner,
} from "../testing/process-recycling-browser-runner-control.js"

function deferred<T>() {
  let resolve!: (value: T) => void, reject!: (error: unknown) => void
  const promise = new Promise<T>((yes, no) => {
    resolve = yes
    reject = no
  })
  return { promise, resolve, reject }
}
function resource(creation: BrowserResourceOwner["creation"]): BrowserResourceOwner {
  return { creation, stopped: false }
}

for (const phase of ["creation", "closure"] as const) {
  test(`stalled context ${phase} cannot block browser shutdown`, async () => {
    const stalled = deferred<{ close(): Promise<void> }>()
    const context = resource(
      phase === "creation"
        ? stalled.promise
        : Promise.resolve({ close: () => new Promise<void>(() => {}) }),
    )
    let browserClosed = 0
    const browser = resource(
      Promise.resolve({
        async close() {
          browserClosed++
        },
      }),
    )
    const contexts = new Set([context]),
      browsers = new Set([browser])
    const errors = await closeBrowserResources(contexts, browsers, 5)
    expect(errors).toHaveLength(1)
    expect(String(errors[0])).toContain(`resource ${phase}`)
    expect(browserClosed).toBe(1)
    expect(browser.stopped).toBe(true)
    expect(browsers.size).toBe(0)
    expect(contexts.size).toBe(0)
    if (phase === "creation") stalled.resolve({ async close() {} })
  })
}

test("unconfirmed browser shutdown retains ownership instead of declaring scratch disposable", async () => {
  const browser = resource(Promise.resolve({ close: () => new Promise<void>(() => {}) }))
  const browsers = new Set([browser])
  const errors = await closeBrowserResources(new Set<BrowserResourceOwner>(), browsers, 5)
  expect(errors).toHaveLength(1)
  expect(browser.stopped).toBe(false)
  expect(browsers.has(browser)).toBe(true)
})

test("timed-out browser creation remains attached to eventual teardown", async () => {
  const creation = deferred<{ close(): Promise<void> }>()
  const browser = resource(creation.promise),
    browsers = new Set([browser])
  await expect(stopBrowserResource(browsers, browser, 5)).rejects.toThrow("resource creation")
  expect(browsers.has(browser)).toBe(true)
  let closed = 0
  creation.resolve({
    async close() {
      closed++
    },
  })
  await creation.promise
  await Promise.resolve()
  await Promise.resolve()
  expect(closed).toBe(1)
  expect(browser.stopped).toBe(true)
  expect(browsers.size).toBe(0)
})

test("concurrent normal and signal teardown close each resource once", async () => {
  const closing = deferred<void>()
  let closed = 0
  const browser = resource(
    Promise.resolve({
      close() {
        closed++
        return closing.promise
      },
    }),
  )
  const browsers = new Set([browser])
  const first = stopBrowserResource(browsers, browser, 100)
  const second = stopBrowserResource(browsers, browser, 100)
  expect(first).toBe(second)
  await Promise.resolve()
  await Promise.resolve()
  expect(closed).toBe(1)
  closing.resolve()
  await Promise.all([first, second])
  expect(browsers.size).toBe(0)
})
