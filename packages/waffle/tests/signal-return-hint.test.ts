import { expect, test } from "bun:test"
import { runInterruptibleImport } from "../core/control/signal-restart.js"
import { SIGNAL_STATE_WORDS } from "../proc/directory/admission.js"
import { Wasi } from "../core/index.js"
import { packedControl, TaggedCells } from "../proc/control.js"
import { SignalDispatcher } from "../proc/abi/signal-dispatcher.js"
import {
  changeSignalMask,
  clearSignalPendingBit,
  clearQueuedPendingBit,
  publishTimerPendingBit,
  signalPending,
  requestSignal,
  signalBit,
  SignalMaskHow,
  takeSignal,
  type SignalTransport,
} from "../proc/signals.js"
import { Signal } from "../proc/types.js"
import { compileWat } from "./fixtures/preview1-runtime.js"
import { dispatcherOf, transport, viewOf, WatchedHint } from "./fixtures/signal-return-host.js"
import { TestVfs } from "./vfs-test-fs.js"

// The hint that every returning call asks: it may be raised for nothing, but it is never clear
// while a handler that was already due has not run.

const ROW_ID = 7

/** As the import wrapper does when a call returns. */
function returnFromCall(dispatcher: SignalDispatcher): void {
  if (dispatcher.deliveryHinted) dispatcher.dispatchAfterEffect()
}

/** Claims as libc's dispatch does, and records which handlers ran. */
function recordRuns(dispatcher: SignalDispatcher, signals: SignalTransport): number[] {
  const ran: number[] = []
  dispatcher.bind(() => {
    ran.push(takeSignal(signals.signalState, signals.interrupt))
    return 1
  })
  return ran
}

test("a signal blocked after it was sent stops asking every call for the full check", () => {
  const signals = transport()
  const dispatcher = dispatcherOf(viewOf(signals))
  let runs = 0
  dispatcher.bind(() => {
    takeSignal(signals.signalState, signals.interrupt)
    return ++runs
  })
  const changeMask = (how: number) =>
    changeSignalMask(signals.signalState, how, signalBit(Signal.SIGINT), signals.interrupt)

  requestSignal(signals, Signal.SIGINT, true)
  changeMask(SignalMaskHow.BLOCK)
  expect(dispatcher.deliveryHinted).toBe(true)
  dispatcher.dispatchAfterEffect()
  expect(dispatcher.deliveryHinted).toBe(false)

  changeMask(SignalMaskHow.UNBLOCK)
  expect(dispatcher.deliveryHinted).toBe(true)
  dispatcher.dispatchAfterEffect()
  expect(runs).toBe(1)
  expect(dispatcher.deliveryHinted).toBe(false)
})

test("calls ask for the signals the image has now, as in a fork child's mode", () => {
  const parent = transport()
  const child = transport()
  const view = viewOf(parent)
  const dispatcher = dispatcherOf(view)
  recordRuns(dispatcher, parent)
  expect(dispatcher.deliveryHinted).toBe(false)

  requestSignal(child, Signal.SIGINT, true)
  view.signals = child
  expect(dispatcher.deliveryHinted).toBe(true)
  view.signals = parent
  expect(dispatcher.deliveryHinted).toBe(false)
  requestSignal(parent, Signal.SIGINT, true)
  expect(dispatcher.deliveryHinted).toBe(true)
})

test("two pending signals both run their handlers before a call returns", () => {
  const signals = transport()
  const dispatcher = dispatcherOf(viewOf(signals))
  const ran = recordRuns(dispatcher, signals)
  requestSignal(signals, Signal.SIGTERM, true)
  requestSignal(signals, Signal.SIGINT, true)
  returnFromCall(dispatcher)
  expect(ran).toEqual([Signal.SIGINT, Signal.SIGTERM])
})

test("a call that returns while another thread takes one signal still runs the other's handler", () => {
  const interrupt = new WatchedHint()
  const signals = transport({ interrupt })
  const dispatcher = dispatcherOf(viewOf(signals))
  const ran = recordRuns(dispatcher, signals)
  // The later signal holds the hint, and another thread takes that one.
  requestSignal(signals, Signal.SIGINT, true)
  requestSignal(signals, Signal.SIGTERM, true)
  let returned = 0
  interrupt.onWritten = () => {
    if (returned++ > 0) return
    returnFromCall(dispatcher)
    expect(ran).toEqual([Signal.SIGINT])
  }
  clearSignalPendingBit(signals.signalState, Signal.SIGTERM, interrupt)
  expect(returned).toBeGreaterThan(0)
})

test("a signal that arrives during the full check runs its handler before the call returns", () => {
  const interrupt = new WatchedHint()
  const signals = transport({ interrupt })
  const dispatcher = dispatcherOf(viewOf(signals))
  const ran = recordRuns(dispatcher, signals)
  // A signal blocked after it was sent leaves a hint for nothing, which starts the full check.
  requestSignal(signals, Signal.SIGINT, true)
  changeSignalMask(signals.signalState, SignalMaskHow.BLOCK, signalBit(Signal.SIGINT), interrupt)
  let arrived = false
  interrupt.onLoad = () => {
    if (arrived) return
    arrived = true
    requestSignal(signals, Signal.SIGTERM, true)
  }
  returnFromCall(dispatcher)
  expect(arrived).toBe(true)
  expect(ran).toEqual([Signal.SIGTERM])
})

test("a signal that arrives in a runtime_shm call runs its handler before the call returns", async () => {
  const signals = transport()
  const dispatcher = dispatcherOf(viewOf(signals))
  const ran = recordRuns(dispatcher, signals)
  const threads = 4
  const wasi = new Wasi({
    args: [],
    env: {},
    fs: new TestVfs(),
    preopens: {},
    stdout() {},
    stderr() {},
    sleep() {},
    // A Worker always guards its imports.
    guardImport() {},
    signalDispatcher: dispatcher,
    namespaces: {
      runtime_shm: {
        parallelism: () => {
          requestSignal(signals, Signal.SIGINT, true)
          return threads
        },
      },
    },
  })
  const module = new WebAssembly.Module(
    await compileWat(
      "shm-import.wat",
      `(module (import "runtime_shm" "parallelism" (func (result i32))))`,
    ),
  )
  const parallelism = wasi.imports(module).runtime_shm!.parallelism as () => number
  expect(parallelism()).toBe(threads)
  expect(ran).toEqual([Signal.SIGINT])
})

class CountedSignals extends TaggedCells {
  peeks = 0
  override peek(index: number): bigint {
    this.peeks++
    return super.peek(index)
  }
}

test("a completed blocking import with no hint makes one pending scan and one fatal check", () => {
  const cells = new BigInt64Array(
    new SharedArrayBuffer(SIGNAL_STATE_WORDS * BigInt64Array.BYTES_PER_ELEMENT),
  )
  const signalState = new CountedSignals(cells.fill(packedControl(ROW_ID, 0)), ROW_ID)
  const view = viewOf(transport({ signalState }))
  let fatalChecks = 0
  const dispatcher = new SignalDispatcher({
    signalView: () => view,
    checkFatal: () => void fatalChecks++,
  })
  dispatcher.bind(() => {
    throw new Error("no signal was sent")
  })
  expect(
    runInterruptibleImport(
      dispatcher,
      () => 1,
      () => 0,
    ),
  ).toBe(1)
  expect(signalState.peeks).toBe(SIGNAL_STATE_WORDS - 1)
  expect(fatalChecks).toBe(1)
  expect(dispatcher.deliveryHinted).toBe(false)
  expect(signalState.peeks).toBe(SIGNAL_STATE_WORDS - 1)
})

test("a concurrent timer publication stays visible through another removal", () => {
  const interrupt = new WatchedHint()
  const signals = transport({ interrupt })
  const dispatcher = dispatcherOf(viewOf(signals))
  dispatcher.bind(() => 0)
  const { signalState } = signals
  publishTimerPendingBit(signalState, Signal.SIGINT, interrupt)
  let observed = false
  interrupt.beforeClear = () => {
    publishTimerPendingBit(signalState, Signal.SIGTERM, interrupt)
    clearSignalPendingBit(signalState, Signal.SIGINT, interrupt)
    interrupt.onWritten = () => {
      expect(dispatcher.deliveryHinted).toBe(true)
      observed = true
    }
  }
  clearQueuedPendingBit(signalState, Signal.SIGINT, interrupt)
  expect(observed).toBe(true)
  expect(signalPending(signals)).toBe(true)
  interrupt.onWritten = () => {}
  clearQueuedPendingBit(signalState, Signal.SIGTERM, interrupt)
  dispatcher.dispatchAfterEffect()
  expect(dispatcher.deliveryHinted).toBe(false)
})

test("a second retirement cannot clear a reserved hint or hide a second publication", () => {
  const interrupt = new WatchedHint()
  const signals = transport({ interrupt })
  const dispatcher = dispatcherOf(viewOf(signals))
  const ran = recordRuns(dispatcher, signals)
  requestSignal(signals, Signal.SIGINT, true)
  interrupt.beforeClear = () => {
    expect(interrupt.load()).toBeLessThan(0)
    requestSignal(signals, Signal.SIGINT, true)
    clearSignalPendingBit(signals.signalState, Signal.SIGINT, interrupt)
    requestSignal(signals, Signal.SIGTERM, true)
  }
  interrupt.afterClear = () => {
    returnFromCall(dispatcher)
    expect(ran).toEqual([Signal.SIGTERM])
  }
  clearSignalPendingBit(signals.signalState, Signal.SIGINT, interrupt)
  returnFromCall(dispatcher)
  expect(ran).toEqual([Signal.SIGTERM])
  expect(dispatcher.deliveryHinted).toBe(false)
})

test("SIGKILL replaces a reserved hint even after another publication", () => {
  const interrupt = new WatchedHint()
  const signals = transport({ interrupt })
  requestSignal(signals, Signal.SIGINT, true)
  interrupt.beforeClear = () => {
    expect(interrupt.load()).toBeLessThan(0)
    requestSignal(signals, Signal.SIGTERM, true)
    requestSignal(signals, Signal.SIGKILL, true)
  }
  clearSignalPendingBit(signals.signalState, Signal.SIGINT, interrupt)
  expect(interrupt.load()).toBe(Signal.SIGKILL)
  expect(signalPending(signals)).toBe(true)
})
