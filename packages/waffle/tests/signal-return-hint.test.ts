import { expect, test } from "bun:test"
import { Wasi } from "../core/index.js"
import { packedControl, TaggedCells } from "../proc/control.js"
import type { SignalDispatcher } from "../proc/abi/signal-dispatcher.js"
import {
  changeSignalMask,
  clearSignalPendingBit,
  requestSignal,
  signalBit,
  SignalMaskHow,
  takeSignal,
  type SignalTransport,
} from "../proc/signals.js"
import { Signal } from "../proc/types.js"
import { compileWat } from "./fixtures/preview1-runtime.js"
import { dispatcherOf, transport, viewOf } from "./fixtures/signal-return-host.js"
import { TestVfs } from "./vfs-test-fs.js"

// The hint that every returning call asks: it may be raised for nothing, but it is never clear
// while a handler that was already due has not run.

const ROW_ID = 7

/** A hint word that calls back at each step another thread could see or act between. */
class WatchedHint extends TaggedCells {
  onWritten: () => void = () => {}
  onLoad: () => void = () => {}
  constructor() {
    const cells = new BigInt64Array(new SharedArrayBuffer(BigInt64Array.BYTES_PER_ELEMENT))
    cells[0] = packedControl(ROW_ID, 0)
    super(cells, ROW_ID)
  }
  override load(index = 0): number {
    this.onLoad()
    return super.load(index)
  }
  override compareExchange(index: number, expected: number, replacement: number): number {
    const previous = super.compareExchange(index, expected, replacement)
    this.onWritten()
    return previous
  }
}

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
