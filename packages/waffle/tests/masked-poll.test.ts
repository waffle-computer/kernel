import { afterAll, beforeAll, expect, test } from "bun:test"
import { createRuntime, type Runtime } from "../index.js"
import { buildMaskedPollGuests } from "./fixtures/masked-poll-guests.js"
import {
  installMaskedPollGuests,
  MaskedPollGuest,
  runMaskedPollGuest,
  type MaskedPollBinary,
} from "./fixtures/masked-poll-run.js"

// `runtime_proc.ppoll` through the real runtime and Workers: the temporary mask holds for the
// whole wait, a handler it lets in ends the wait with EINTR, and the caller's mask comes back.
// tests/masked-poll-browser-runner.ts runs the same guests in Chromium, Firefox and WebKit.

const CASE_CAP_MS = 45_000
let runtime: Runtime | undefined
let binaries: readonly MaskedPollBinary[] = []

beforeAll(async () => {
  runtime = createRuntime({ filesystem: { storage: "memory" } })
  binaries = await buildMaskedPollGuests()
  await installMaskedPollGuests(runtime, binaries)
}, CASE_CAP_MS)

afterAll(async () => {
  await runtime?.dispose()
})

const cases: readonly [MaskedPollGuest, string][] = [
  [MaskedPollGuest.UNBLOCK, "a signal another process sends ends a wait whose mask unblocks it"],
  [
    MaskedPollGuest.PENDING,
    "a pending signal waits for a blocking mask or a ready descriptor, else ends the wait",
  ],
  [MaskedPollGuest.BLOCK_DURING_WAIT, "the temporary mask holds a signal until the call returns"],
  [MaskedPollGuest.NULL_MASK, "a NULL mask answers as poll_oneoff does"],
  [MaskedPollGuest.ERRORS, "bad records or a mask outside memory fail before the mask changes"],
  [MaskedPollGuest.THREAD, "a secondary thread's wait takes the signal thread_kill sends it"],
  [
    MaskedPollGuest.THREAD_PROCESS,
    "a signal sent to the process reaches the one wait that lets it in",
  ],
]

for (const [guest, title] of cases) {
  test(
    title,
    async () => {
      const binary = binaries.find((entry) => entry.guest === guest)!
      const outcome = await runMaskedPollGuest(runtime!, binary)
      expect(outcome).toEqual({ guest, exit: { kind: "exited", code: 0, status: 0 } })
    },
    CASE_CAP_MS,
  )
}
