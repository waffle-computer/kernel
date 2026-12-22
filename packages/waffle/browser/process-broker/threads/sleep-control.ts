import { SLEEP_CONTROL_BYTES, SleepControl } from "../../../core/control/sleep.js"
import { preparedContinuations } from "../../../core/wasi/preview1-abi-summary.js"
import { bytes, type RuntimeReservations } from "../../../memory/reservations.js"
import { runtimeBudgetBytes } from "../../../memory/runtime-budget.js"
import { hasSleepHooks, defaultIdleTimeoutMs } from "../../worker/sleep/profile.js"
import { isBuiltinPreview1Source } from "../../worker/source.js"
import type { WorkerLaunchOptions } from "../contracts.js"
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

/** Whether the image of a continuation launch has only state that a sleep can keep. */
export function canSleepLaunch(launch: WorkerLaunchOptions): boolean {
  return (
    isBuiltinPreview1Source(launch.worker) &&
    !launch.graphics &&
    !launch.memoryGroup &&
    !launch.memories?.length &&
    !launch.request.sharedMemory &&
    !launch.request.threaded &&
    !launch.network &&
    participates(launch.request.module)
  )
}

export function canSleepImage(child: MainImage): boolean {
  const launch = child.continuation
  if (!launch || !child.continuationPin || child.sharedGuest || child.graphics) return false
  return canSleepLaunch(launch)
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
