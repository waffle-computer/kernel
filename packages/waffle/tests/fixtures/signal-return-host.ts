import { SignalDispatcher } from "../../proc/abi/signal-dispatcher.js"
import { outcomeWord } from "../../proc/outcome.js"
import {
  createSignalState,
  setSignalDisposition,
  SignalDisposition,
  type SignalTransport,
  type SignalView,
} from "../../proc/signals.js"
import { Signal } from "../../proc/types.js"

// One process's signals and dispatcher without a Worker, for tests that place a step exactly.

const cell = () => new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT))

/** The signals of one process that handles SIGINT and SIGTERM. */
export function transport(parts: Partial<SignalTransport> = {}): SignalTransport {
  const signals: SignalTransport = {
    signalState: createSignalState(),
    interrupt: cell(),
    requestedSignal: cell(),
    outcome: outcomeWord(),
    ...parts,
  }
  for (const signal of [Signal.SIGINT, Signal.SIGTERM])
    setSignalDisposition(signals.signalState, signal, SignalDisposition.HANDLE)
  return signals
}

export function viewOf(signals: SignalTransport): SignalView {
  return {
    physicalOutcome: signals.outcome,
    physicalInterrupt: signals.interrupt,
    signals,
    spawnDiagnostic: "",
  }
}

export const dispatcherOf = (view: SignalView) =>
  new SignalDispatcher({ signalView: () => view, checkFatal: () => {} })
