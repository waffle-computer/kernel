import { expect, spyOn, test } from "bun:test"
import { createWorkerSignalView } from "../browser/worker/fork-controller.js"
import { createJobStopController } from "../browser/worker/job-stop.js"
import { createFrontEndWaitImports } from "../browser/worker/supervised-waits.js"
import {
  PARK_LANE_BYTES,
  parkLaneStopAck,
  parkLaneWaitCells,
  readWaitRegistration,
} from "../core/control/park-lane.js"
import { DispatchFlags, MAX_SIGNAL_NESTING } from "../core/control/signal-restart.js"
import { WasiExit } from "../core/index.js"
import { SignalDispatcher } from "../proc/abi/signal-dispatcher.js"
import { controlStore } from "../proc/control.js"
import {
  changeSignalMask,
  createLocalSignalTransport,
  encodeJobStop,
  fenceSignalClaims,
  JOB_STOP_ACK_FUTEX,
  requestSignal,
  setSignalDisposition,
  SignalClaim,
  SignalDisposition,
  SignalMaskHow,
  takeSignal,
} from "../proc/signals.js"
import { Signal } from "../proc/types.js"

const winch = Signal.SIGWINCH
const finite = 1n
const status = { ok: 0, mismatch: 1, timeout: 2, trap: -1 } as const
const stopToken = 5

/** Exercise the actual wait imports, job-stop acknowledgement, cells and dispatcher together. */
function main(signalClaim: SignalClaim = SignalClaim.MAIN) {
  const parkLane = new SharedArrayBuffer(PARK_LANE_BYTES)
  const park = new Int32Array(parkLane, 0, 1)
  const ack = parkLaneStopAck(parkLane)
  const cells = parkLaneWaitCells(parkLane)
  const memory = new WebAssembly.Memory({ initial: 1, maximum: 1, shared: true })
  const signals = { ...createLocalSignalTransport(), park }
  const { signalState, interrupt } = signals
  const view = createWorkerSignalView(signals)
  const jobStop = new Int32Array(new SharedArrayBuffer(4))
  const hooks = {
    landing: false,
    terminal: (): number => 0,
    checkFatal: (): void => {},
    beforePark: (): void => {},
    stopped: (): void => {},
  }
  const stop = createJobStopController(
    undefined,
    () => true,
    () => hooks.stopped(),
  )
  stop.bind(jobStop, ack, undefined, park)
  const dispatcher = new SignalDispatcher({
    signalClaim,
    signalView: () => view,
    checkFatal: () => hooks.checkFatal(),
    hasPendingLanding: () => hooks.landing,
    parkIfJobStopped: () => {
      hooks.beforePark()
      stop.parkWhileStopped()
    },
  })
  const waits = createFrontEndWaitImports({
    memory: () => memory,
    parkLane,
    stop,
    signals: { dispatcher, park },
    terminal: () => hooks.terminal(),
  })
  const wait = (timeout = finite, expected = 0) => waits.__waffle_wait32(0, expected, timeout, 0)
  const pending = (sig: number = winch) => {
    requestSignal(signals, sig)
    controlStore(interrupt, 0, 0)
  }
  const clean = () => {
    expect(readWaitRegistration(cells)).toBeNull()
    expect(Atomics.load(ack, 0)).toBe(0)
  }
  const claim = () => takeSignal(signalState, interrupt)
  const handled: number[] = []
  const receive = () => {
    clean()
    handled.push(claim())
    return DispatchFlags.RAN
  }
  setSignalDisposition(signalState, winch, SignalDisposition.HANDLE)
  dispatcher.bind(receive)
  return {
    wait,
    waits,
    stop,
    hooks,
    pending,
    clean,
    dispatcher,
    handled,
    claim,
    receive,
    cells,
    ack,
    jobStop,
    signalState,
  }
}

test("both widths preserve comparison, validation and zero timeout with coalesced pending delivery", () => {
  const m = main()
  const wait64 = m.waits.__waffle_wait64
  m.pending()
  m.pending()
  expect(m.dispatcher.canDispatchAtCheckpoint()).toBe(false)
  expect(wait64(1, 0n, finite, 0)).toBe(status.trap)
  expect(m.waits.__waffle_wait32(0, 0, finite, -1)).toBe(status.trap)
  expect(m.handled).toEqual([])
  expect(m.wait(finite, 1)).toBe(status.mismatch)
  m.pending()
  expect(wait64(0, 0n, 0n, 0)).toBe(status.timeout)
  m.pending()
  expect(wait64(0, 0n, finite, 8)).toBe(status.ok)
  m.pending()
  expect(m.wait()).toBe(status.ok)
  expect(m.handled).toEqual([winch, winch, winch, winch])
  m.clean()
})

test("a wait whose value already changed never registers, and still parks for a stop", () => {
  const m = main()
  const entered = spyOn(m.stop, "onFutexWaitEnter")
  expect(m.wait(finite, 1)).toBe(status.mismatch)
  expect(m.waits.__waffle_wait64(0, 1n, finite, 0)).toBe(status.mismatch)
  expect(entered).not.toHaveBeenCalled()
  let stops = 0
  m.hooks.stopped = () => {
    stops++
    controlStore(m.jobStop, 0, 0)
  }
  controlStore(m.jobStop, 0, encodeJobStop(Signal.SIGSTOP, stopToken))
  expect(m.wait(finite, 1)).toBe(status.ok)
  expect(stops).toBeGreaterThan(0)
  m.hooks.terminal = () => 1
  expect(m.wait(finite, 1)).toBe(status.trap)
  expect(entered).not.toHaveBeenCalled()
  m.clean()
  m.hooks.terminal = () => 0
  expect(m.wait()).toBe(status.timeout)
  expect(entered).toHaveBeenCalledTimes(1)
})

test("a zero hint across native return and re-registration cannot strand a delivery", () => {
  const m = main()
  let publish = true
  m.hooks.terminal = () => {
    if (publish && !readWaitRegistration(m.cells)) {
      publish = false
      m.pending()
    }
    return 0
  }
  expect(m.wait()).toBe(status.timeout)
  expect(m.handled).toEqual([winch])
  m.pending()
  expect(m.wait()).toBe(status.ok)
  expect(m.handled).toEqual([winch, winch])
})

test("only an eligible main skips sleep, and ignored and blocked signals leave the wait intact", () => {
  for (const claim of [SignalClaim.PROCESS_WIDE, SignalClaim.MEMBER]) {
    const other = main(claim)
    other.pending()
    expect(other.wait()).toBe(status.timeout)
    expect(other.handled).toEqual([])
    expect(other.claim()).toBe(winch)
  }
  const m = main()
  setSignalDisposition(m.signalState, winch, SignalDisposition.IGNORE)
  m.pending()
  expect(m.wait()).toBe(status.timeout)
  setSignalDisposition(m.signalState, winch, SignalDisposition.HANDLE)
  changeSignalMask(m.signalState, SignalMaskHow.BLOCK, 1n << BigInt(winch - 1))
  m.pending()
  expect(m.wait()).toBe(status.timeout)
  changeSignalMask(m.signalState, SignalMaskHow.SETMASK, 0n)
  m.hooks.landing = true
  expect(m.wait()).toBe(status.timeout)
  m.hooks.landing = false
  m.dispatcher.enterCritical()
  expect(m.wait()).toBe(status.timeout)
  m.dispatcher.exitCritical()
  m.dispatcher.bind(undefined)
  expect(m.wait()).toBe(status.timeout)
  expect(m.handled).toEqual([])
  m.dispatcher.bind(m.receive)
  expect(m.wait()).toBe(status.ok)
  expect(m.handled).toEqual([winch])
})

test("a nested handler can wait under a fresh registration, and a guest unwind clears both waits", () => {
  const m = main()
  const seen: number[] = []
  const jump = new WebAssembly.RuntimeError("handler unwind")
  m.hooks.terminal = () => {
    const registration = readWaitRegistration(m.cells)
    if (registration) {
      expect(Atomics.load(m.ack, 0)).toBe(JOB_STOP_ACK_FUTEX)
      seen.push(registration.generation)
    }
    return 0
  }
  m.dispatcher.bind(() => {
    m.receive()
    if (m.handled.length === 2) throw jump
    m.dispatcher.exitCritical()
    m.pending()
    return m.wait()
  })
  m.pending()
  expect(caught(m.wait)).toBe(jump)
  expect(m.handled).toEqual([winch, winch])
  expect(seen).toEqual([1, 2])
  m.clean()
  expect(m.dispatcher.isInCriticalSection).toBe(false)
})

test("a wait at the nesting limit may sleep, leaving the outer drain to claim", () => {
  const m = main()
  m.dispatcher.bind(() => {
    m.receive()
    m.dispatcher.exitCritical()
    if (m.handled.length > MAX_SIGNAL_NESTING) return DispatchFlags.RAN
    m.pending()
    if (m.handled.length === MAX_SIGNAL_NESTING) expect(m.wait()).toBe(status.timeout)
    else m.dispatcher.dispatchPendingSignals()
    return DispatchFlags.RAN
  })
  m.pending()
  expect(m.wait()).toBe(status.ok)
  expect(m.handled).toHaveLength(MAX_SIGNAL_NESTING + 1)
  m.clean()
})

test("only an unchanged delivery can suppress a skip after the empty attempt cap", () => {
  const m = main()
  let attempts = 0
  m.dispatcher.bind(() => {
    attempts++
    return DispatchFlags.NONE
  })
  m.pending()
  expect(m.wait()).toBe(status.ok)
  expect(attempts).toBeGreaterThan(1)
  expect(m.wait()).toBe(status.timeout)
  m.clean()
  setSignalDisposition(m.signalState, winch, SignalDisposition.IGNORE)
  setSignalDisposition(m.signalState, winch, SignalDisposition.HANDLE)
  m.pending()
  m.dispatcher.bind(m.receive)
  expect(m.wait()).toBe(status.ok)
  expect(m.handled).toEqual([winch])
})

test("the empty attempt cannot absorb a park advance during the thunk or a different pending set", () => {
  const m = main()
  m.dispatcher.bind(() => {
    m.pending()
    return DispatchFlags.NONE
  })
  m.pending()
  expect(m.wait()).toBe(status.ok)
  m.dispatcher.bind(() => DispatchFlags.NONE)
  expect(m.wait()).toBe(status.ok)
  setSignalDisposition(m.signalState, Signal.SIGUSR1, SignalDisposition.HANDLE)
  // Change the set without a main-park bump.
  const transport = { ...createLocalSignalTransport(), signalState: m.signalState }
  requestSignal(transport, Signal.SIGUSR1)
  m.dispatcher.bind(m.receive)
  expect(m.wait()).toBe(status.ok)
  expect(m.handled).toEqual([Signal.SIGUSR1, winch])
})

test("a stop first observed in dispatch parks with its own token and preserves the native timeout", () => {
  const m = main()
  const order: string[] = []
  m.hooks.terminal = () => {
    if (order.length === 0 && !readWaitRegistration(m.cells)) {
      order.push("timeout")
      m.pending()
    }
    return 0
  }
  m.hooks.beforePark = () => {
    if (order.length !== 1) return
    m.clean()
    Atomics.store(m.jobStop, 0, encodeJobStop(Signal.SIGSTOP, stopToken))
  }
  m.hooks.stopped = () => {
    if (Atomics.load(m.jobStop, 0) === 0) return
    expect(m.handled).toEqual([])
    expect(Atomics.load(m.ack, 0)).toBe(stopToken)
    order.push("continue")
    Atomics.store(m.jobStop, 0, 0)
  }
  expect(m.wait()).toBe(status.timeout)
  expect(order).toEqual(["timeout", "continue"])
  expect(m.handled).toEqual([winch])
  m.clean()
})

function caught(wait: () => number) {
  try {
    return wait()
  } catch (error) {
    return error
  }
}

test("retirement and fatal exceptions propagate intact, numeric fatal results trap", () => {
  const m = main()
  const retired = new WasiExit(1)
  const fatal = new WasiExit(137)
  m.hooks.terminal = () => {
    throw retired
  }
  expect(caught(m.wait)).toBe(retired)
  m.clean()
  m.hooks.terminal = () => Signal.SIGKILL
  expect(m.wait()).toBe(status.trap)
  m.clean()
  m.hooks.terminal = () => 0
  m.hooks.checkFatal = () => {
    throw fatal
  }
  m.pending()
  expect(caught(m.wait)).toBe(fatal)
  m.clean()
})

test("the predecessor can finish a winning claim but cannot take one after its exec fence", () => {
  const m = main()
  m.dispatcher.bind(() => {
    const claimed = m.claim()
    fenceSignalClaims(m.signalState)
    m.pending()
    m.handled.push(claimed)
    return DispatchFlags.RAN
  })
  m.pending()
  expect(m.wait()).toBe(status.ok)
  expect(m.handled).toEqual([winch])
  expect(m.wait()).toBe(status.timeout)
  expect(m.claim()).toBe(0)
})

test("a fatal throw while resuming a stop clears the stop token and never enters a handler", () => {
  const m = main()
  const exit = new WasiExit(137)
  Atomics.store(m.jobStop, 0, encodeJobStop(Signal.SIGSTOP, stopToken))
  m.hooks.stopped = () => {
    expect(Atomics.load(m.ack, 0)).toBe(stopToken)
    throw exit
  }
  m.pending()
  expect(caught(m.wait)).toBe(exit)
  m.clean()
  expect(m.handled).toEqual([])
})

test("a stop and a numeric fatal result at the final check override guest progress", () => {
  const m = main()
  let resumed = false
  m.dispatcher.bind(() => {
    m.receive()
    return DispatchFlags.RAN
  })
  // The last dispatcher check is over. Only the return to the guest can park this stop.
  m.hooks.beforePark = () => {
    if (!m.handled.length) return
    m.hooks.checkFatal = () => {
      Atomics.store(m.jobStop, 0, encodeJobStop(Signal.SIGSTOP, stopToken))
    }
  }
  m.hooks.terminal = () => (resumed ? Signal.SIGKILL : 0)
  m.hooks.stopped = () => {
    resumed = true
    Atomics.store(m.jobStop, 0, 0)
  }
  m.pending()
  expect(m.wait()).toBe(status.trap)
  expect(resumed).toBe(true)
  m.clean()
})
