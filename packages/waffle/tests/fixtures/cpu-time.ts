import { MICROS_PER_TICK } from "../../core/control/clock-ticks.js"
import { directoryRow } from "../../proc/directory/admission.js"
import {
  chargeCpuTime,
  childrenCpuTime,
  cpuAccount,
  creditChildCpuTime,
  processCpuTime,
} from "../../proc/directory/cpu-time.js"
import type { DirectoryHandle } from "../../proc/directory.js"

export function accountOf(handle: DirectoryHandle) {
  return cpuAccount(directoryRow(handle.directory, handle.slot), handle.pid)
}

/** Charge finished time to `handle`, as one of its Workers does before a wait. */
export function chargeTicks(handle: DirectoryHandle, ticks: number, process = handle): void {
  const machine = directoryRow(handle.directory, handle.slot)
  chargeCpuTime(accountOf(process), machine, ticks * MICROS_PER_TICK)
}

export function creditChildTicks(handle: DirectoryHandle, ticks: number): void {
  creditChildCpuTime(accountOf(handle), ticks * MICROS_PER_TICK)
}

function ticks(micros: number | undefined): number | undefined {
  return micros === undefined ? undefined : micros / MICROS_PER_TICK
}

/** The row's own time and its waited children's, in ticks. Undefined once the row is reused. */
export function usedTicks(handle: DirectoryHandle) {
  const account = accountOf(handle)
  return {
    own: ticks(processCpuTime(handle.directory, handle.slot, handle.pid)),
    children: ticks(childrenCpuTime(account)),
  }
}
