import { createWorkerSignalView } from "../../browser/worker/fork-controller.js"
import { DispatchFlags, type RestartClassValue } from "../../core/control/signal-restart.js"
import { Wasi } from "../../core/wasi.js"
import { SignalDispatcher } from "../../proc/abi/signal-dispatcher.js"
import {
  createLocalSignalTransport,
  pendingSignalBits,
  requestSignal,
  setSignalDisposition,
  signalBit,
  signalPending,
  SignalDisposition,
  takeSignal,
} from "../../proc/signals.js"
import { Signal } from "../../proc/types.js"
import { VfsRuntimeClient, type VfsConnection } from "../../vfs/runtime-bridge.js"
import { loadGrantRequirements } from "../../vfs/transport/grant-requirements.js"
import {
  CallHold,
  LaneState,
  VfsOpcode,
  WORD_CALL_HOLD,
  WORD_STATE,
  wakeLaneWaiters,
} from "../../vfs/transport/lane-layout.js"
import { guestFunction } from "./publication-wasm.js"

export interface OpenScenario {
  readonly raw?: boolean
  readonly stopAt?: number
  readonly deferred?: Signal
  readonly oflags?: number
  readonly close?: boolean
  readonly restart?: boolean
}

export interface OpenRequest extends OpenScenario {
  readonly connection: VfsConnection
  readonly module: WebAssembly.Module
  readonly started: Int32Array
}

export interface OpenResult {
  readonly code: number
  readonly opens: number
  readonly stops: number
  readonly handlers: number
  readonly pending: bigint
  readonly restartAtExit: number | undefined
  readonly recorded: readonly RestartClassValue[]
  readonly dropGrants: number[]
  readonly idle: boolean
}

const MAX_ATTEMPTS = 64
const NOT_STARTED = 0

class OpenDispatcher extends SignalDispatcher {
  readonly recorded: RestartClassValue[] = []

  override recordDeferredRestartClass(cls: RestartClassValue): void {
    this.recorded.push(cls)
    super.recordDeferredRestartClass(cls)
  }
}

function run(input: OpenRequest): OpenResult {
  const { connection, module, started } = input
  const ctrl = new Int32Array(connection.sab)
  const signals = createLocalSignalTransport()
  setSignalDisposition(signals.signalState, Signal.SIGINT, SignalDisposition.HANDLE)
  setSignalDisposition(signals.signalState, Signal.SIGALRM, SignalDisposition.HANDLE)
  const dispatcher = new OpenDispatcher({
    signalView: () => createWorkerSignalView(signals),
    checkFatal() {},
  })
  let active = false
  let opens = 0
  let stops = 0
  let stopped = false
  let handlers = 0
  let probes = 0
  const dropGrants: number[] = []
  const idle = () =>
    Atomics.load(ctrl, WORD_STATE) === LaneState.IDLE &&
    Atomics.load(ctrl, WORD_CALL_HOLD) === CallHold.NONE
  function onRequest(opcode: number) {
    if (!active) return
    if (opcode === VfsOpcode.DROP_DOWNLOAD) dropGrants.push(loadGrantRequirements(ctrl).length)
    if (opcode !== VfsOpcode.OPENAT) return
    opens++
    if (opens === 1) {
      // Deliver only once the page has a real pending request.
      if (Atomics.wait(started, 0, NOT_STARTED, 10_000) === "timed-out")
        throw new Error("pending open did not start")
    }
    stopped = opens === input.stopAt
    const signal = input.deferred ?? (input.raw ? Signal.SIGALRM : Signal.SIGINT)
    if (opens === 1 && !stopped) requestSignal(signals, signal)
    if (input.stopAt && opens === input.stopAt + 1) postMessage({ fill: true })
    // Bound a regression that keeps withdrawing on the one unclaimed alarm.
    if (input.raw && opens === MAX_ATTEMPTS) requestSignal(signals, Signal.SIGINT)
  }
  const fs = new VfsRuntimeClient(connection, undefined, { onRequest })
  const wasi = new Wasi({
    args: [],
    env: {},
    fs,
    preopens: { "/": "/" },
    stdout() {},
    stderr() {},
    sleep() {},
    signalDispatcher: dispatcher,
    interruptPending: () => signalPending(signals),
    checkFatal() {
      if (!input.raw || opens !== 2) return
      // Recheck the same live wait with SIGALRM still pending, then deliver SIGINT.
      if (++probes === 1) wakeLaneWaiters(ctrl)
      else requestSignal(signals, Signal.SIGINT)
    },
    isJobStopped: () => stopped,
    parkIfJobStopped() {
      if (!idle()) throw new Error("parked on a live VFS request")
      stopped = false
      stops++
    },
  })
  let restartAtExit: number | undefined
  function exitCritical() {
    if (!input.deferred) return
    if (handlers !== 0 || pendingSignalBits(signals.signalState) !== signalBit(input.deferred))
      throw new Error("signal was not deferred")
    restartAtExit = dispatcher.exitCriticalAndDispatch()
  }
  const env = { exitCritical, oflags: input.oflags ?? 0 }
  const instance = new WebAssembly.Instance(module, wasi.imports(module, { env }))
  if (!input.raw)
    dispatcher.bind(() => {
      if (!idle()) throw new Error("handler on a live VFS request")
      dispatcher.noteClaimed(takeSignal(signals.signalState, signals.interrupt))
      handlers++
      const errno = guestFunction(instance, "handle")(Number(input.close === true))
      if (errno) throw new Error(`nested stat or close failed (${errno})`)
      return DispatchFlags.RAN | (input.restart ? DispatchFlags.SA_RESTART : DispatchFlags.NONE)
    })
  if (input.deferred) dispatcher.enterCritical()
  const code = wasi.start(instance, () => {
    active = true
  })
  const pending = pendingSignalBits(signals.signalState)
  return {
    code,
    opens,
    stops,
    handlers,
    dropGrants,
    idle: idle(),
    pending,
    restartAtExit,
    recorded: dispatcher.recorded,
  }
}

self.onmessage = ({ data }: MessageEvent<OpenRequest>) => {
  try {
    postMessage(run(data))
  } catch (error) {
    postMessage({ error: String(error) })
  }
}
