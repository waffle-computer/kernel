import { packedControl, TaggedCells } from "../../proc/control.js"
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

const ROW_ID = 7
/** A hint word that calls back at each step another thread could see or act between. */
export class WatchedHint extends TaggedCells {
  beforeClear?: () => void
  afterClear?: () => void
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
    const before = replacement === 0 ? this.beforeClear : undefined
    if (before) {
      this.beforeClear = undefined
      before()
    }
    const previous = super.compareExchange(index, expected, replacement)
    if (before) this.afterClear?.()
    this.onWritten()
    return previous
  }
}
