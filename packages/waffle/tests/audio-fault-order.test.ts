import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test"
import { AUDIO_ERRNO } from "../browser/audio/protocol.js"
import type { AudioFaultOrderReport } from "./fixtures/audio/audio-fault-order-worker.js"
import { SUBPROCESS_TEST_MS } from "./subprocess-caps.js"

setDefaultTimeout(SUBPROCESS_TEST_MS)

let worker: Worker | undefined
let report: AudioFaultOrderReport

beforeAll(async () => {
  const reported = Promise.withResolvers<AudioFaultOrderReport>()
  worker = new Worker(new URL("./fixtures/audio/audio-fault-order-worker.ts", import.meta.url).href)
  worker.onerror = (event) => reported.reject(new Error(event.message))
  worker.onmessage = (event: MessageEvent<AudioFaultOrderReport>) => reported.resolve(event.data)
  report = await reported.promise
}, SUBPROCESS_TEST_MS)

afterAll(() => worker?.terminate())

test("a blocked wait returns -EIO wherever the mixer fails, and never sleeps through the wake", () => {
  expect(report.waits.length).toBeGreaterThan(0)
  for (const outcome of report.waits) {
    expect(outcome).toEqual({ result: AUDIO_ERRNO.IO, sleptOut: 0 })
  }
})

test("a write the mixer fails under never reports a closed stream", () => {
  expect(report.writes.length).toBeGreaterThan(0)
  expect(report.writes.map((outcome) => outcome.result)).not.toContain(AUDIO_ERRNO.PIPE)
})

test("a wait on a closed stream never returns the state of the next stream in its slot", () => {
  expect(report.reusedWaits.length).toBeGreaterThan(0)
  for (const outcome of report.reusedWaits) {
    expect(outcome).toEqual({ result: AUDIO_ERRNO.PIPE, sleptOut: 0 })
  }
})

test("a wait on a closed stream never returns the state of its cleared slot", () => {
  expect(report.clearedWaits.length).toBeGreaterThan(0)
  // The slot is cleared before the wait first looks at its state, so the stream is already unknown.
  expect(report.clearedWaits[0]).toEqual({ result: AUDIO_ERRNO.BADF, sleptOut: 0 })
  for (const outcome of report.clearedWaits.slice(1)) {
    expect(outcome).toEqual({ result: AUDIO_ERRNO.PIPE, sleptOut: 0 })
  }
})

test("a write to a closed stream never returns the next stream's mixer failure", () => {
  const results = report.reusedWrites.map((outcome) => outcome.result)
  expect(results).toContain(AUDIO_ERRNO.BADF)
  expect(results).not.toContain(AUDIO_ERRNO.IO)
})

test("no step of a mixer failure looks like a closed stream", () => {
  expect(report.stores.map((seen) => seen.wait)).not.toContain(AUDIO_ERRNO.PIPE)
  expect(report.stores.map((seen) => seen.write)).not.toContain(AUDIO_ERRNO.PIPE)
  expect(report.stores.at(-1)).toEqual({ wait: AUDIO_ERRNO.IO, write: AUDIO_ERRNO.IO })
})
