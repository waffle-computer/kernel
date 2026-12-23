import { expect, test } from "bun:test"
import { memoizeLoad } from "../core/control/memoize-load.js"

test("memoizeLoad recovers after a transient rejection and shares one settled promise across calls", async () => {
  let calls = 0
  let releaseRetry: (() => void) | undefined
  const expected = { ready: true }
  const load = memoizeLoad<typeof expected>(() => {
    calls++
    if (calls === 1) return Promise.reject(new Error("transient import failure"))
    return new Promise((resolve) => {
      releaseRetry = () => resolve(expected)
    })
  })

  await expect(load()).rejects.toThrow("transient import failure")
  expect(calls).toBe(1)

  const second = load()
  const third = load()
  expect(calls).toBe(2)
  expect(second).toBe(third)
  releaseRetry!()
  expect(await second).toBe(expected)

  // Subsequent warm calls reuse the exact settled promise without invoking load again.
  expect(load()).toBe(second)
  expect(await load()).toBe(expected)
  expect(calls).toBe(2)
})
