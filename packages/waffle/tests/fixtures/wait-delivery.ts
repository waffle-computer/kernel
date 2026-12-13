import { createWorkerSignalView } from "../../browser/worker/fork-controller.js"
import { SignalDispatcher } from "../../proc/abi/signal-dispatcher.js"
import { DispatchFlags } from "../../core/control/signal-restart.js"
import { observeWorkerParks } from "../../proc/intrinsics.js"
import { takeSignal, type SignalTransport } from "../../proc/signals.js"
import { Signal } from "../../proc/types.js"

/** A check-to-sleep gap, or two waits separated by an empty dispatch attempt. */
export const Delivery = {
  WINDOW: "window",
  UNCHANGED: "unchanged",
  REPUBLISHED: "republished",
} as const

export interface WaitDelivery {
  readonly kind: (typeof Delivery)[keyof typeof Delivery]
  readonly signals: SignalTransport
  readonly attempts: Int32Array
  readonly receipts: Int32Array
}

export function bindDelivery(input: WaitDelivery, hold: () => void) {
  const { signals, kind } = input
  const view = createWorkerSignalView(signals)
  let claimable = kind === Delivery.WINDOW
  const dispatcher = new SignalDispatcher({
    signalView: () => view,
    checkFatal() {},
  })
  dispatcher.bind(() => {
    Atomics.add(input.attempts, 0, 1)
    if (!claimable) return DispatchFlags.NONE
    if (takeSignal(signals.signalState, signals.interrupt) !== Signal.SIGWINCH)
      throw new Error("unexpected wait delivery")
    Atomics.add(input.receipts, 0, 1)
    return DispatchFlags.RAN
  })
  if (kind === Delivery.WINDOW) observeWorkerParks({ park: hold, resume() {} })
  return {
    binding: { dispatcher, park: signals.park! },
    betweenWaits() {
      if (kind === Delivery.WINDOW) return false
      hold()
      claimable = kind === Delivery.REPUBLISHED
      return true
    },
  }
}
