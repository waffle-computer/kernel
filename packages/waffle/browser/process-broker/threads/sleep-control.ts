import { SLEEP_CONTROL_BYTES, SleepControl } from "../../../core/control/sleep.js"
import { preparedContinuations } from "../../../core/wasi/preview1-abi-summary.js"
import { bytes, type RuntimeReservations } from "../../../memory/reservations.js"
import { runtimeBudgetBytes } from "../../../memory/runtime-budget.js"
import { hasSleepHooks, defaultIdleTimeoutMs } from "../../sleep-profile.js"
import type { MainImage } from "./main-launch.js"
import type { ThreadParkHold } from "./park.js"

const participants = new WeakMap<WebAssembly.Module, boolean>()

export function participates(module: WebAssembly.Module): boolean {
  if (!preparedContinuations.has(module)) return false
  const known = participants.get(module)
  if (known !== undefined) return known
  const enabled = hasSleepHooks(module)
  participants.set(module, enabled)
  return enabled
}

export function canSleepImage(child: MainImage): boolean {
  const launch = child.continuation
  if (!child.builtinPreview1 || !launch || !child.continuationPin) return false
  return (
    !child.sharedGuest &&
    !child.graphics &&
    !launch.graphics &&
    !launch.memoryGroup &&
    !launch.request.sharedMemory &&
    !launch.request.threaded &&
    !launch.network &&
    participates(launch.request.module)
  )
}

export function sleepControls(
  reservations: RuntimeReservations,
  park: ThreadParkHold,
  timeout?: number,
) {
  const sleepControl = reservations.buffer("control", {
    kind: "fixed-buffer",
    length: bytes(SLEEP_CONTROL_BYTES),
  })
  park.retainControl(reservations.charge("control", sleepControl))
  const idleSleepTimeoutMs =
    timeout ?? defaultIdleTimeoutMs(runtimeBudgetBytes(reservations) !== null)
  return { control: new SleepControl(sleepControl), request: { sleepControl, idleSleepTimeoutMs } }
}
