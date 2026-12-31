/** How long whole programs have run, added up from their rows. In a test nobody changes these meanwhile, so it needs no lock. */
import { byteOf } from "../../kernel/core/host/scheduler.ts"
import { longTime, LongTime } from "../../kernel/core/long-times.ts"
import { NONE, P } from "../../kernel/tables/layout.ts"
import type { Tables } from "../../kernel/tables/readers.ts"

const timeIn = (kernel: Tables, slot: number, field: P, which: LongTime): number =>
  longTime(kernel.proc(slot, field), kernel.bytes[byteOf(slot, which)]!)

/** That of every thread of the process, and of those that are over, in units of 0.01 ms. */
export function processTime(kernel: Tables, slot: number): number {
  const home = kernel.proc(slot, P.Home)
  let sum = timeIn(kernel, home, P.CpuPast, LongTime.Past)
  for (let at = home; at !== NONE; at = kernel.nextThread(at))
    sum += timeIn(kernel, at, P.Cpu, LongTime.Cpu)
  return sum
}
/** That of the children that the process has waited for, with that of their own children. */
export const childrenTime = (kernel: Tables, slot: number): number =>
  timeIn(kernel, kernel.proc(slot, P.Home), P.CpuChildren, LongTime.Children)
