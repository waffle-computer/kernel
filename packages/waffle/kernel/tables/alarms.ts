import { ofShared } from "../../store/clock.ts"
import { P, PROC_BASE } from "./layout.ts"
import type { Tables } from "./readers.ts"
/** `left` until it rings, or 0 if it isn't set, and then again each `every`, unless that is 0. In milliseconds. */
export interface AlarmSetting {
  left: number
  every: number
}

export const rowOf = (slot: number): number => PROC_BASE + slot * P.WORDS

export const processOf = (kernel: Tables, slot: number): number => rowOf(kernel.homeOf(slot))

export const scratch = new Float64Array(1)

export const halves = new Int32Array(scratch.buffer)

export function double({ words }: Tables, at: number): number {
  halves[0] = words[at]!
  halves[1] = words[at + 1]!
  return scratch[0]!
}

/**
 * When this thread has to ring, on its Worker's own clock, or Infinity. It asks without the lock: only the thread that sees to
 * the alarm goes by the answer, and `ringAlarm` looks again.
 */
export function alarmOf(kernel: Tables, slot: number): number {
  const row = processOf(kernel, slot)
  return kernel.words[row + P.AlarmBy] === slot + 1
    ? ofShared(double(kernel, row + P.AlarmAt))
    : Infinity
}
