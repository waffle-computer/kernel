import { expect, test } from "bun:test"
import { throwFailures } from "./continuation-fork-cases.js"

/** Firefox and WebKit record only frames in `stack`, never the error's name or message. */
function frameOnly<E extends Error>(error: E, frame: string): E {
  error.stack = `${frame}@http://127.0.0.1/tests.js:1:1\n`
  return error
}

function thrown(failures: readonly unknown[]): unknown {
  try {
    throwFailures(failures)
  } catch (error) {
    return error
  }
  return undefined
}

function message(failures: readonly unknown[]): string {
  const error = thrown(failures)
  if (!(error instanceof AggregateError)) throw new Error(`Expected an aggregate, got ${error}`)
  return error.message
}

test("a single failure is thrown unchanged", () => {
  const primary = frameOnly(new Error("primary reason"), "exercise")
  expect(thrown([primary])).toBe(primary)
  expect(thrown([])).toBeUndefined()
})

test("frame-only stacks keep each name and message, primary first, then cleanup in order", () => {
  const primary = frameOnly(new Error("primary reason"), "exercise")
  const dispose = frameOnly(new TypeError("dispose reason"), "dispose")
  const teardown = frameOnly(new RangeError("teardown reason"), "teardown")
  expect(message([primary, dispose, teardown])).toBe(
    [
      "primary: Error: primary reason",
      "  exercise@http://127.0.0.1/tests.js:1:1",
      "cleanup: TypeError: dispose reason",
      "  dispose@http://127.0.0.1/tests.js:1:1",
      "cleanup: RangeError: teardown reason",
      "  teardown@http://127.0.0.1/tests.js:1:1",
    ].join("\n"),
  )
})

test("a nested case aggregate and a foreign aggregate keep every inner reason once", () => {
  const primary = frameOnly(new Error("primary reason"), "exercise")
  const dispose = frameOnly(new TypeError("dispose reason"), "dispose")
  const nested = frameOnly(thrown([primary, dispose]) as Error, "withContinuation")
  const stop = frameOnly(new Error("stop reason"), "terminate")
  const foreign = frameOnly(new AggregateError([stop], "Worker stop failed"), "stopWorkers")
  const text = message([nested, foreign])
  expect(text).toBe(
    [
      "primary: AggregateError: primary: Error: primary reason",
      "    exercise@http://127.0.0.1/tests.js:1:1",
      "  cleanup: TypeError: dispose reason",
      "    dispose@http://127.0.0.1/tests.js:1:1",
      "  withContinuation@http://127.0.0.1/tests.js:1:1",
      "cleanup: AggregateError: Worker stop failed",
      "  stopWorkers@http://127.0.0.1/tests.js:1:1",
      "  inner: Error: stop reason",
      "    terminate@http://127.0.0.1/tests.js:1:1",
    ].join("\n"),
  )
})

test("a stack that already begins with the heading does not repeat it", () => {
  const primary = new Error("primary reason")
  const cleanup = new TypeError("cleanup reason")
  const text = message([primary, cleanup])
  expect(text.split("primary reason")).toHaveLength(2)
  expect(text.split("cleanup reason")).toHaveLength(2)
  expect(text.startsWith("primary: Error: primary reason\n")).toBe(true)
  expect(text).toContain("\ncleanup: TypeError: cleanup reason\n")
})
