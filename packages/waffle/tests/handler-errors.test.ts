import { afterAll, beforeAll, expect, test } from "bun:test"
import { createRuntime, type Runtime } from "../index.js"
import { buildHandlerErrorGuests } from "./fixtures/handler-error-guests.js"
import {
  expectedOutcome,
  HandlerEnding,
  HandlerWait,
  runHandlerErrorGuests,
  type HandlerErrorOutcome,
} from "./fixtures/handler-error-run.js"

// A handler that traps, overflows the stack or exits leaves the import that ran it, through the
// real runtime and Workers. tests/handler-errors-browser-runner.ts runs the same guests in Chromium,
// Firefox and WebKit, tests/handler-error-imports.test.ts covers host errors, and the `exit` program
// of tests/pthread-conformance covers `pthread_exit`.

const SUITE_CAP_MS = 120_000
let runtime: Runtime | undefined
let outcomes: readonly HandlerErrorOutcome[] = []

beforeAll(async () => {
  runtime = createRuntime({ filesystem: { storage: "memory" } })
  outcomes = await runHandlerErrorGuests(runtime, await buildHandlerErrorGuests())
}, SUITE_CAP_MS)

afterAll(async () => {
  await runtime?.dispose()
})

for (const wait of Object.values(HandlerWait)) {
  for (const ending of Object.values(HandlerEnding)) {
    test(`a handler's ${ending} leaves a ${wait} wait`, () => {
      const outcome = outcomes.find((entry) => entry.wait === wait && entry.ending === ending)
      expect(outcome).toEqual(expectedOutcome({ wait, ending }))
    })
  }
}
