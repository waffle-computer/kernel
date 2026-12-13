import { expect, test } from "bun:test"
import {
  describeWorkerError,
  workerCompletionMessage,
  workerFinishResult,
} from "../browser/worker/completion.js"
import { WorkerMessageType } from "../browser/worker/message-types.js"
import { processOutcome } from "../proc/outcome.js"
import { describeStartError } from "../proc/start-diagnostic.ts"
import { ProcessExitKind } from "../proc/types.js"

test("an uncaught Wasm exception after entry exits with status 1 and a text diagnostic", () => {
  const error = new WebAssembly.Exception(new WebAssembly.Tag({ parameters: ["i32"] }), [42])
  const diagnostic = "Uncaught WebAssembly.Exception"
  expect(describeWorkerError(error)).toBe(diagnostic)
  expect(describeStartError(error)).toBe(diagnostic)
  const result = { error }
  const finish = workerFinishResult(result, true)
  expect(finish.startupFailure).toBe(false)
  expect(finish.ownResult).toEqual({ kind: ProcessExitKind.EXITED, code: 1 })
  const message = workerCompletionMessage(result, processOutcome(finish.ownResult), {
    ...finish,
    runtime: true,
    legacy: false,
    settled: false,
    sleep: "atomics",
    cleanupErrors: [],
  })
  expect(message).toMatchObject({
    type: WorkerMessageType.ERROR,
    code: 1,
    message: diagnostic,
    diagnostic,
  })
})

test("a Wasm trap keeps its own error text", () => {
  const trap = new WebAssembly.RuntimeError("unreachable")
  expect(describeWorkerError(trap)).toContain("RuntimeError: unreachable")
  expect(describeStartError(trap)).toContain("RuntimeError: unreachable")
})
