import { expect, test } from "bun:test"
import { packedControl, TaggedCells } from "../proc/control.ts"
import { SIGNAL_STATE_WORDS } from "../proc/directory/admission.ts"
import {
  clearQueuedPendingBit,
  isDeliverableCell,
  mayHoldPendingSignal,
  publishSignal,
  publishTimerPendingBit,
  setSignalDisposition,
  SignalDisposition,
  takeSignalWithInfo,
} from "../proc/signals.ts"
import { Signal } from "../proc/types.ts"

const pid = 0x7fffffff
const last = SIGNAL_STATE_WORDS - 1
function taggedWords() {
  const cells = new BigInt64Array(
    new SharedArrayBuffer(SIGNAL_STATE_WORDS * BigInt64Array.BYTES_PER_ELEMENT),
  )
  return cells.fill(packedControl(pid, 0))
}

test("tagged readiness matches the signal predicate even with a high PID and a clear hint", () => {
  const state = new TaggedCells(taggedWords(), pid)
  expect(mayHoldPendingSignal(state)).toBe(false)
  setSignalDisposition(state, Signal.SIGWINCH, SignalDisposition.HANDLE)
  setSignalDisposition(state, Signal.SIGPIPE, SignalDisposition.IGNORE)
  for (const index of [Signal.SIGHUP, last]) {
    // Exhaust the low byte, including both pending sources, blocking, sealing and the exec fence.
    for (let value = 0; value <= 0xff; value++) {
      state.store(index, value)
      expect(mayHoldPendingSignal(state)).toBe(isDeliverableCell(value))
    }
    state.store(index, 0)
  }
  const hint = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT))
  setSignalDisposition(state, last, SignalDisposition.HANDLE)
  publishTimerPendingBit(state, last)
  publishSignal(state, Signal.SIGWINCH)
  expect(takeSignalWithInfo(state, hint)).toMatchObject({
    signal: Signal.SIGWINCH,
    source: "standard",
  })
  Atomics.store(hint, 0, 0)
  expect(takeSignalWithInfo(state, hint)).toMatchObject({ signal: last, source: "queued" })
  clearQueuedPendingBit(state, last, hint)
  expect(takeSignalWithInfo(state, hint).signal).toBe(0)
})

test("collection during the last empty tagged load invalidates a negative scan", () => {
  const identity = new BigInt64Array(new SharedArrayBuffer(BigInt64Array.BYTES_PER_ELEMENT))
  Atomics.store(identity, 0, packedControl(pid, 1))
  class CollectingCells extends TaggedCells {
    override peek(index: number): bigint {
      const value = super.peek(index)
      if (index === last) Atomics.store(identity, 0, packedControl(pid, 0))
      return value
    }
  }
  const state = new CollectingCells(taggedWords(), pid, {
    buffer: identity.buffer,
    byteOffset: 0,
    id: pid,
  })
  expect(() => mayHoldPendingSignal(state)).toThrow("incarnation was collected")
  expect(() => mayHoldPendingSignal(state)).toThrow("incarnation was collected")
})
