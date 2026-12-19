import { describe, expect, test } from "bun:test"
import { ENOSYS } from "../core/control/errno.js"
import { DescriptorTable } from "../core/descriptors.js"
import { ProcessABI, type ProcessService } from "../proc/abi.js"
import { SignalDispatcher } from "../proc/abi/signal-dispatcher.js"
import { RuntimeSignalMode } from "../proc/abi/signal-handlers.js"
import { FORK_LANDING_PENDING } from "../proc/abi/temporary-mask.js"
import { controlLoad, type ControlCells } from "../proc/control.js"
import {
  blockedPendingSignals,
  changeSignalMask,
  clearQueuedPendingBit,
  createLocalSignalTransport,
  createSignalState,
  demoteQueuedPending,
  fenceSignalClaims,
  publishQueuedValue,
  publishSignal,
  publishTimerPendingBit,
  requestSignal,
  resetImageSignalsWithStop,
  setSignalDisposition,
  SignalDisposition,
  SignalMaskHow,
  takeSignal,
  type SignalView,
} from "../proc/signals.js"
import { ProcessErrno, Signal } from "../proc/types.js"
import { TestVfs } from "./vfs-test-fs.js"

// A signal's default action is claimed by the change that makes it due, and the code that made
// the change must carry it out. No other change may take the pending signal away.

const bit = (signal: number) => 1n << BigInt(signal - 1)

/** Cells after a secondary that blocks nothing sealed an exec, with `signals` pending on main. */
function sealedCells(publish: (state: ControlCells) => void) {
  const state = createSignalState()
  const interrupt = new Int32Array(new SharedArrayBuffer(4))
  changeSignalMask(state, SignalMaskHow.BLOCK, bit(Signal.SIGTERM) | bit(Signal.SIGTSTP))
  publish(state)
  fenceSignalClaims(state, { mask: 0n, pending: 0n })
  return { state, reset: () => resetImageSignalsWithStop(state, interrupt) }
}

describe("a pending default signal that an exec seal unblocked", () => {
  const publishBoth = (state: ControlCells) => {
    publishSignal(state, Signal.SIGTERM)
    publishSignal(state, Signal.SIGTSTP)
  }
  const due = { fatal: Signal.SIGTERM, stop: Signal.SIGTSTP }

  test("waits for the reset", () => {
    expect(sealedCells(publishBoth).reset()).toEqual(due)
  })

  test("outlives a mask change by the old main image", () => {
    const { state, reset } = sealedCells(publishBoth)
    expect(changeSignalMask(state, SignalMaskHow.BLOCK, bit(Signal.SIGUSR2)).fatal).toBe(0)
    expect(reset()).toEqual(due)
  })

  test("outlives the loss of its queued value", () => {
    const { state, reset } = sealedCells((cells) => {
      publishQueuedValue(cells, Signal.SIGTERM, false)
      publishQueuedValue(cells, Signal.SIGTSTP, false)
    })
    for (const signal of [Signal.SIGTERM, Signal.SIGTSTP]) {
      demoteQueuedPending(state, signal)
      clearQueuedPendingBit(state, signal)
    }
    expect(reset()).toEqual(due)
  })

  test("outlives a timer signal that the exec clears beside it", () => {
    const { state, reset } = sealedCells((cells) => {
      publishBoth(cells)
      publishTimerPendingBit(cells, Signal.SIGTERM)
      publishTimerPendingBit(cells, Signal.SIGTSTP)
    })
    clearQueuedPendingBit(state, Signal.SIGTERM)
    clearQueuedPendingBit(state, Signal.SIGTSTP)
    expect(reset()).toEqual(due)
  })
})

test("a disposition change without job control refuses a stop it makes due", () => {
  const state = createSignalState()
  setSignalDisposition(state, Signal.SIGTSTP, SignalDisposition.HANDLE)
  publishSignal(state, Signal.SIGTSTP)
  const restore = () => setSignalDisposition(state, Signal.SIGTSTP, SignalDisposition.DEFAULT)
  expect(restore).toThrow("a stop signal became due without job control")
})

const unused = (): never => {
  throw new Error("unexpected service operation")
}

/** A Phase 1 fork child's `runtime_proc`, whose handler runs `onDispatch`. */
function forkChild(onDispatch: (abi: ProcessABI) => void = unused) {
  const signals = createLocalSignalTransport()
  const execs: unknown[] = []
  const memory = new WebAssembly.Memory({ initial: 1 })
  const service = {
    cwd: unused,
    startStatus: unused,
    waitJob: unused,
    jobEmpty: unused,
    jobCleanupReady: unused,
    wait: unused,
    waitid: unused,
    childExited: unused,
    kill: unused,
    killJob: unused,
    jobOf: unused,
    defaultSignal: unused,
  } satisfies ProcessService
  const signalView: SignalView = {
    signals,
    spawnDiagnostic: "",
    physicalOutcome: signals.outcome,
    physicalInterrupt: signals.interrupt,
    onTerminalSignal: unused,
  }
  const signalDispatcher = new SignalDispatcher({
    signalView: () => signalView,
    checkFatal: () => {},
  })
  const abi: ProcessABI = new ProcessABI({
    processIdentity: { pid: 7, parentPid: 0 },
    memory,
    descriptors: new DescriptorTable(),
    fs: new TestVfs(),
    pid: 7,
    signals,
    signalView,
    signalDispatcher,
    service,
  })
  signalDispatcher.bind(() => {
    onDispatch(abi)
    return 0
  })
  abi.enterChildMode({
    childPid: 77,
    parentLogicalPid: 7,
    exec: (request) => {
      execs.push(request)
      return 0
    },
  })
  return { abi, signals, execs, memory }
}

const EXEC_REQUEST = new TextEncoder().encode(
  JSON.stringify({ executable: "/bin/true", argv: ["true"], env: {}, cwd: "/", fds: [] }),
)

test("exec returns the landing when a handler ends the fork child first", () => {
  const child = forkChild((abi) => abi.markLandingPending())
  setSignalDisposition(child.signals.signalState, Signal.SIGUSR1, SignalDisposition.HANDLE)
  requestSignal(child.signals, Signal.SIGUSR1)
  new Uint8Array(child.memory.buffer).set(EXEC_REQUEST)
  expect(child.abi.imports.exec!(0, EXEC_REQUEST.length)).toBe(FORK_LANDING_PENDING)
  expect(child.execs).toEqual([])
})

describe("a fork child that makes a pending stop signal due", () => {
  const SIGSET = 64
  const pendingStop = () => {
    const child = forkChild()
    const { signalState } = child.signals
    changeSignalMask(signalState, SignalMaskHow.BLOCK, bit(Signal.SIGTSTP))
    publishSignal(signalState, Signal.SIGTSTP)
    return child
  }

  test("is refused when it unblocks the signal", () => {
    const { abi, memory } = pendingStop()
    new DataView(memory.buffer).setBigUint64(SIGSET, 0n, true)
    const result = abi.imports.signal_mask!(SignalMaskHow.SETMASK, SIGSET, 0)
    expect(result).toBe(-ProcessErrno.NOTSUP)
  })

  test("is refused when it restores the default action", () => {
    const child = forkChild()
    const { signalState } = child.signals
    setSignalDisposition(signalState, Signal.SIGTSTP, SignalDisposition.HANDLE)
    publishSignal(signalState, Signal.SIGTSTP)
    const result = child.abi.imports.signal!(Signal.SIGTSTP, RuntimeSignalMode.DEFAULT)
    expect(result).toBe(-ProcessErrno.NOTSUP)
    expect(blockedPendingSignals(signalState)).toBe(0n)
    expect(controlLoad(signalState, Signal.SIGTSTP)).toBe(SignalDisposition.DEFAULT)
  })
})

test("spawn in a fork child runs a due handler before it refuses", () => {
  let runs = 0
  const child = forkChild(() => {
    takeSignal(child.signals.signalState, child.signals.interrupt)
    runs++
  })
  setSignalDisposition(child.signals.signalState, Signal.SIGUSR1, SignalDisposition.HANDLE)
  requestSignal(child.signals, Signal.SIGUSR1)
  expect(child.abi.imports.spawn!(0, 0)).toBe(-ENOSYS)
  expect(runs).toBe(1)
})
