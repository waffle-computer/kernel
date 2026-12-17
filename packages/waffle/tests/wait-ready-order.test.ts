import { expect, test } from "bun:test"
import {
  runUnifiedWaitLoop,
  WaitLoopStatus,
  WaitProbeKind,
  WaitWordKind,
  type SelectedWaitWord,
} from "../core/wasi/wait-loop.js"

// `readyBeforeSignal` answers as Linux does: what is ready, then a pending signal, then the timeout.
// `poll_oneoff`, `ppoll` and `epoll_pwait` set it for a temporary mask or a guest with a signal
// dispatcher. Without it, as in `runtime_proc.poll`, the signal comes first.

const word = () => new Int32Array(new SharedArrayBuffer(4))
const words: readonly SelectedWaitWord[] = [
  { kind: WaitWordKind.PARK, word: word() },
  { kind: WaitWordKind.DIRECTORY, word: word() },
  { kind: WaitWordKind.LEGACY, word: undefined, mixedSources: true },
]
const parked = () => {
  throw new Error("the wait parked")
}

for (const selected of words) {
  test(`${selected.kind}: what is ready wins over a pending signal`, () => {
    const outcome = runUnifiedWaitLoop<string>({
      selectWord: () => selected,
      isInterrupted: () => true,
      readyBeforeSignal: true,
      probe: () => ({ kind: WaitProbeKind.READY, value: "ready" }),
      wait: parked,
      sleep: parked,
    })
    expect(outcome).toEqual({ status: WaitLoopStatus.READY, value: "ready" })
  })

  test(`${selected.kind}: a pending signal wins over an expired timeout and never parks`, () => {
    let probes = 0
    const outcome = runUnifiedWaitLoop<string>({
      selectWord: () => selected,
      isInterrupted: () => true,
      readyBeforeSignal: true,
      probe: () => {
        probes++
        return { kind: WaitProbeKind.PENDING, waitMs: 0 }
      },
      wait: parked,
      sleep: parked,
    })
    expect(outcome).toEqual({ status: WaitLoopStatus.INTERRUPTED })
    expect(probes).toBe(1)
  })

  test(`${selected.kind}: by default a pending signal wins before any probe`, () => {
    const outcome = runUnifiedWaitLoop<string>({
      selectWord: () => selected,
      isInterrupted: () => true,
      probe: () => {
        throw new Error("the wait probed")
      },
      wait: parked,
      sleep: parked,
    })
    expect(outcome).toEqual({ status: WaitLoopStatus.INTERRUPTED })
  })
}
